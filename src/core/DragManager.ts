import {
  SortableEvent,
  SortableGroup,
  SelectionManagerInterface,
  DragManagerInterface,
  MoveEvent,
} from '../types/index.js'
import { DropZone } from './DropZone.js'
import { type SortableEventSystem } from './EventSystem.js'
import { globalDragState, type ActiveDrag } from './GlobalDragState.js'
import {
  hideControlled,
  setControlledHidden,
  restoreControlledHidden,
  isModifierHeld,
  createDragClone,
  DUPLICATE_CLASS,
} from '../utils/dom.js'
import { SelectionManager } from './SelectionManager.js'
import { KeyboardManager } from './KeyboardManager.js'
import { GhostManager } from './GhostManager.js'
import { GroupManager } from './GroupManager.js'

// Global registry of DragManager instances for cross-zone operations
const dragManagerRegistry = new Map<HTMLElement, DragManager>()

/**
 * Whether an event carries pointer coordinates worth trusting.
 *
 * `(0, 0)` is read as "no coordinates" for SYNTHETIC events only. jsdom
 * defaults `clientX`/`clientY` to 0, and Firefox under Playwright delivers
 * pointermove with coordinates frozen at the pointerdown position — both look
 * exactly like a drag pinned to the viewport's top-left corner, and acting on
 * them misplaces every insertion.
 *
 * A TRUSTED event is taken at face value, corner included. That distinction
 * only started to matter with `nativeDrag` (#165): before it, no real HTML5
 * drag could ever reach these gates, so the sentinel cost nothing. Now a user
 * who genuinely drags into the top-left corner would otherwise be read as
 * coordless — which drops `html5GrabOrigin`, makes `html5DragRect` return
 * null, and freezes sorting for any `swapThreshold > 0` (#130 re-armed).
 */
/**
 * Cursor override for the current gesture, set through `setDragCursor`.
 *
 * Module-level, not per instance, and deliberately so: a document has one
 * drag and one cursor at a time, and the rule it installs is document-wide.
 * Per-instance state gets this wrong in both directions — the zone being
 * dragged OVER is the one that knows a drop will be refused, but only the
 * SOURCE zone is consulted when mapping to `dropEffect`; and whichever
 * instance ends its drag removes the shared rule while the other instance's
 * override stays set, silently forcing its `dropEffect` for the rest of the
 * page's life.
 */
let dragCursorOverride: string | null = null

/** `<style>` element id carrying an active {@link DragManager.setDragCursor}. */
const DRAG_CURSOR_STYLE_ID = 'resortable-drag-cursor'

/** `dropEffect` for the active cursor override, or null if it maps to none. */
function overrideDropEffect(): 'copy' | 'move' | 'link' | 'none' | null {
  switch (dragCursorOverride) {
    case 'copy':
      return 'copy'
    case 'move':
      return 'move'
    case 'alias':
    case 'link':
      return 'link'
    case 'no-drop':
    case 'not-allowed':
      return 'none'
    default:
      return null
  }
}

function hasUsableCoords(e: MouseEvent): boolean {
  if (!Number.isFinite(e.clientX) || !Number.isFinite(e.clientY)) return false
  return e.isTrusted || e.clientX !== 0 || e.clientY !== 0
}

/**
 * The element an event happened on. Dragging selected text makes the Text
 * node itself the target of native drag events, and a Text node has no
 * `closest()` or `matches()`.
 */
function targetElement(e: Event): HTMLElement | null {
  const node = e.target as Node | null
  return (
    node?.nodeType === Node.ELEMENT_NODE ? node : (node?.parentElement ?? null)
  ) as HTMLElement | null
}

/**
 * Handles drag and drop interactions with accessibility support
 * @internal
 */
export class DragManager implements DragManagerInterface {
  private startIndex = -1
  private isPointerDragging = false
  private activePointerId: number | null = null
  // Pre-commit capture phase target — non-null while pointer is captured but
  // the drag has NOT yet committed (gated by `fallbackTolerance`). Distinct
  // from `dragElement`, which only becomes non-null at commit. PR3 #29.
  private pointerCaptureTarget: HTMLElement | null = null
  // `dragElement` holds pointer capture, and the browser draws the cursor
  // from the capture target for the whole drag — so its inline `cursor` is
  // the only one that shows while dragging. Stash the pre-drag value so
  // duplicate mode can swap in `copy` and put it back afterwards.
  private dragElementPreviousCursor = ''
  // True when `choose` was already emitted during the capture phase (legacy
  // parity: choose fires at tap start). commitPointerDrag must then not
  // re-emit it, and a tolerance-abandoned tap must emit `unchoose`.
  private capturePhaseChose = false
  private dragElement: HTMLElement | null = null
  private draggedItems: HTMLElement[] = []
  private _selectionManager: SelectionManager
  private keyboardManager: KeyboardManager
  private enableAccessibility: boolean
  private handle?: string
  private filter?: string
  private onFilter?: (event: Event) => void
  // CSS selector for descendants that should NOT initiate a drag — used
  // for click-through on `<a>` / `<img>` etc. Legacy parity: default
  // `'a, img'`; an empty string disables the default. See issue #30.
  private ignore: string
  private draggable: string
  private delay: number
  private delayOnTouchOnly: number
  private touchStartThreshold: number
  private dragStartTimer?: number
  private dragStartPosition?: { x: number; y: number }
  private swapThreshold?: number
  private invertSwap: boolean
  private invertedSwapThreshold?: number
  // Grab offset + item size captured at HTML5 dragstart, used to synthesize
  // the moving rect for the swap-threshold gate — see `html5DragRect` (#130).
  private html5GrabOrigin: {
    grabX: number
    grabY: number
    width: number
    height: number
  } | null = null
  private direction: 'vertical' | 'horizontal'
  // Fallback system properties.
  //
  // `_forceFallback` / `_fallbackClass` are wired into the pointer drag
  // pipeline (see `attach()` and `startPointerDrag()`). Resortable's
  // pointer-driven path already implements what legacy Sortable calls
  // "fallback mode" — a ghost element following the cursor, no HTML5 DnD.
  // Setting `forceFallback: true` therefore just suppresses the native
  // `dragstart`/`dragover`/etc. listeners so the pointer path is the only
  // active code path. The legacy `_fallbackClone` field is intentionally
  // omitted: `this.ghostManager.getGhostElement()` is the single source of
  // truth for the fallback ghost.
  private _forceFallback: boolean
  // `_nativeDrag` hands the gesture to the HTML5 listeners instead of the
  // pointer pipeline (see `onPointerDown`). Without it those listeners are
  // attached but unreachable: the pointer pipeline `preventDefault()`s
  // `pointerdown`, which stops the browser ever firing `dragstart` (#165).
  // Only a native drag session carries a `DataTransfer` out of the document,
  // so this is the only way a drag can cross into another window or app.
  private _nativeDrag: boolean
  // `pointerType` of the most recent press on this zone, so the native path
  // can tell a touch gesture from a merely touch-capable device.
  private lastPointerDownType = ''
  // True between `dragstart` and `dragend` on the native pipeline. The two
  // pipelines key `globalDragState` differently — `'html5-drag'` versus
  // `pointer-<id>` — so shared machinery asks `currentDragId()` rather than
  // assuming a pointer id.
  private isNativeDragging = false
  // The item actually grabbed to start a native drag, which is not
  // `items[0]` — that is the selection in DOM order. The grabbed item is the
  // one carrying the chosen/drag classes.
  private nativeDragAnchor: HTMLElement | null = null
  private _fallbackClass?: string
  // `_fallbackOnBody` chooses where the pointer-driven ghost is appended:
  // `true` → `document.body` (legacy `fallbackOnBody: true`); `false`
  // (default) → the sortable zone's root element. See PR2 #29.
  private _fallbackOnBody: boolean
  // `_fallbackTolerance` is the minimum Chebyshev pixel distance the pointer
  // must move from pointerdown before the drag actually *commits* — a ghost
  // is created, `choose` / `start` events fire, and `globalDragState`
  // registers an active drag. Below the threshold the pointer is *captured*
  // but no drag side-effects occur (cf. legacy `Sortable.js:826-831`).
  // Default `0` — drag commits immediately, identical to pre-PR3 behaviour.
  // Distinct from `touchStartThreshold`, which *cancels* a delayed-drag if
  // the pointer moves before the hold timer fires (drag-prevention guard).
  // Ordering with `delay`: pointerdown → delay timer → capture phase →
  // (distance reached) → commit phase. See PR3 #29.
  private _fallbackTolerance: number
  // `_fallbackOffsetX` / `_fallbackOffsetY` shift the ghost by a fixed pixel
  // offset relative to the cursor. Positive values move it right / down;
  // negative values move it left / up. Matches legacy `fallbackOffset.x` /
  // `fallbackOffset.y` direction. See PR2 #29.
  private _fallbackOffsetX: number
  private _fallbackOffsetY: number
  private _dragoverBubble: boolean
  private _dropBubble: boolean
  // _removeCloneOnHide is accepted on the public API but is currently a
  // no-op — Resortable has no clone hide/show cycle yet (clones are
  // created on drag start and removed on drag end). Wired here so future
  // implementations of hide/show have an obvious place to read it.
  // @ts-expect-error - kept on the instance so hide/show flow can read it later
  private _removeCloneOnHide: boolean
  private _emptyInsertThreshold: number
  // CSS selector for a surrounding region whose drops this zone also claims,
  // inserting at the nearest end (#126). Read cross-instance in
  // `findSortableContainerUnder`, like `_emptyInsertThreshold`.
  private _hitArea?: string
  private preventOnFilter: boolean
  // `_dataIdAttr` is the configured `data-*` attribute name used as the
  // identity column by toArray() / sort(). It is also forwarded to
  // GhostManager so the ghost clone can strip the original's identity
  // attribute and avoid duplicate matches in DOM queries when the ghost
  // lives inside the zone (PR2 #29 — `fallbackOnBody: false` default).
  private _dataIdAttr: string
  // `sort: false` disables reordering WITHIN this zone (legacy parity) —
  // items can still be dragged OUT (via `group.pull`) or accepted IN (via
  // `group.put`); only same-zone position changes are blocked. Checked at
  // each pipeline's same-zone reorder branch (HTML5 `onDragOver`, pointer
  // `onPointerMove`, and `handleControlledMove`) against the DragManager
  // that owns the zone actually being reordered — NOT always `this`, since
  // an item may have already moved into a different zone mid-drag. #75.
  private sort: boolean
  private _setData?: (dataTransfer: DataTransfer, dragEl: HTMLElement) => void
  // `onMove` is invoked synchronously inside the dragover-driven reorder
  // path with `(MoveEvent, originalEvent)`. Its return value controls the
  // move:
  //   `false`            — cancel (no placeholder shift, no sort/update/change)
  //   `-1`               — force insert BEFORE related (override heuristic)
  //   `1`                — force insert AFTER related (override heuristic)
  //   `void` / `true`    — proceed with the natural heuristic
  // The event-system `'move'` channel is still emitted for internal /
  // plugin subscribers (notification only — cannot cancel). See #33.
  private _onMove?: (
    event: MoveEvent,
    originalEvent: Event
  ) => boolean | -1 | 1 | void
  private ghostManager: GhostManager

  // Controlled mode (see the `controlled` option): consumer-owned nodes are
  // never structurally moved — the placeholder is the only thing that
  // travels, and events carry the intent for the consumer to commit.
  private controlled: boolean
  // Original inline `display` values of items hidden for a controlled
  // pointer drag; null when nothing is hidden.
  private hiddenDisplays: Map<HTMLElement, string> | null = null

  // Last pointer-move seen during an active pointer drag. When the list
  // autoscrolls under a STATIONARY pointer no `pointermove` fires, so the
  // scroll listener replays this event to re-resolve the drop target against
  // the new scroll offset (#124). Null outside a pointer drag.
  private lastPointerMoveEvent: PointerEvent | null = null

  // Modifier that arms duplicate-on-drop (see the `duplicateKey` option).
  // Undefined = feature off. Evaluated live via `syncDuplicate` — the state
  // at drop decides duplicate vs move, not the state at drag start.
  private duplicateKey?: 'ctrl' | 'meta' | 'shift' | 'alt'
  // Whether this zone's drags carry a whole multi-selection (`multiDrag`
  // option). Kept so `isSelectionModifierHeld` can tell selection-toggle
  // modifiers (ctrl/meta/shift) from a configured `duplicateKey` — only
  // relevant when multiSelect is off (see that method for why).
  private multiSelect: boolean

  // rAF handle for a pending replay of `lastPointerMoveEvent`. Two things
  // schedule one: an autoscroll `scroll` tick (#134 — coalesced to one
  // replay per frame so autoscroll's per-frame `scrollBy` doesn't pay a full
  // hit-test each), and a move that the FLIP-animation gate deferred (see
  // `settlingZone`). Null when no replay is scheduled.
  private replayFrame: number | null = null
  // True while a replay re-runs onPointerMove with a STALE pointer event.
  // syncDuplicate must ignore that event's modifier flags — a keyup handled
  // between the real move and the replay would otherwise be clobbered by the
  // old event's held-modifier state.
  private isReplaying = false
  // Zone whose running FLIP animation made the last pointer move bail out.
  // The gate exists because elementFromPoint hits items at their mid-flight
  // transformed positions, which made the target oscillate — but a bare
  // early-return also DROPS the move, so a fast drag (or one that stops
  // before the animation ends) landed short of the release point. Instead
  // the move is replayed each frame until the zone settles, and at drop the
  // zone's animations are finished so the replay resolves against the final
  // layout. Null when no move is waiting on an animation.
  private settlingZone: DropZone | null = null
  // Last pointer position that got past the animation gate (see
  // `deferUntilSettled`). Null outside a pointer drag.
  private resolvedPoint: { x: number; y: number } | null = null

  private groupManager: GroupManager

  private originalTouchActions = new Map<HTMLElement, string>()

  private holdTarget: HTMLElement | null = null
  private holdOriginalStyles: {
    transform: string
    boxShadow: string
    transition: string
  } | null = null
  private savedBodyUserSelect: string = ''

  constructor(
    public zone: DropZone,
    public events: SortableEventSystem,
    groupConfig: string | SortableGroup | undefined,
    options?: {
      enableAccessibility?: boolean
      multiSelect?: boolean
      multiDragKey?: 'ctrl' | 'meta' | 'shift' | 'alt' | null
      selectedClass?: string
      focusClass?: string
      handle?: string
      filter?: string
      onFilter?: (event: Event) => void
      ignore?: string
      draggable?: string
      delay?: number
      delayOnTouchOnly?: number
      touchStartThreshold?: number
      swapThreshold?: number
      invertSwap?: boolean
      invertedSwapThreshold?: number
      direction?: 'vertical' | 'horizontal'
      forceFallback?: boolean
      nativeDrag?: boolean
      fallbackClass?: string
      fallbackOnBody?: boolean
      fallbackTolerance?: number
      fallbackOffsetX?: number
      fallbackOffsetY?: number
      dragoverBubble?: boolean
      dropBubble?: boolean
      removeCloneOnHide?: boolean
      emptyInsertThreshold?: number
      hitArea?: string
      preventOnFilter?: boolean
      dataIdAttr?: string
      ghostClass?: string
      chosenClass?: string
      dragClass?: string
      deselectOnClickOutside?: boolean
      setData?: (dataTransfer: DataTransfer, dragEl: HTMLElement) => void
      onMove?: (
        event: MoveEvent,
        originalEvent: Event
      ) => boolean | -1 | 1 | void
      controlled?: boolean
      sort?: boolean
      duplicateKey?: 'ctrl' | 'meta' | 'shift' | 'alt'
    }
  ) {
    // Initialize group manager
    this.groupManager = new GroupManager(groupConfig)

    // Register this drag manager in the global registry
    dragManagerRegistry.set(this.zone.element, this)

    // Initialize accessibility features
    this.enableAccessibility = options?.enableAccessibility ?? true

    // Initialize handle and filter options
    this.handle = options?.handle
    this.filter = options?.filter
    this.onFilter = options?.onFilter
    // `ignore` defaults to `'a, img'` (legacy parity). Use `??` so an
    // explicit empty string disables the default while `undefined`
    // (option omitted entirely) still falls back to the legacy default.
    this.ignore = options?.ignore ?? 'a, img'

    // Initialize draggable selector and delay options
    this.draggable = options?.draggable || '.sortable-item'
    // Set the draggable selector on the drop zone
    this.zone.setDraggableSelector(this.draggable)
    this.delay = options?.delay || 0
    this.delayOnTouchOnly = options?.delayOnTouchOnly ?? 200
    this.touchStartThreshold = options?.touchStartThreshold || 5

    // Initialize swap behavior options
    // swapThreshold is undefined by default (no threshold checking)
    this.swapThreshold = options?.swapThreshold
    this.invertSwap = options?.invertSwap ?? false
    this.invertedSwapThreshold = options?.invertedSwapThreshold
    this.direction = options?.direction ?? 'vertical'

    // Initialize fallback options (to be fully implemented)
    this._forceFallback = options?.forceFallback ?? false
    this._nativeDrag = (options?.nativeDrag ?? false) && !this._forceFallback
    if (options?.nativeDrag && options?.forceFallback) {
      // Not merely redundant — contradictory. `forceFallback` unbinds the very
      // listeners `nativeDrag` hands the gesture to, so honouring both would
      // leave a drag with no pipeline at all. The pointer path wins.
      console.warn(
        '[resortable] `nativeDrag` was ignored because `forceFallback` is ' +
          'set: forceFallback unbinds the HTML5 listeners that nativeDrag ' +
          'needs. Set only one.'
      )
    }
    this._fallbackClass = options?.fallbackClass
    this._fallbackOnBody = options?.fallbackOnBody ?? false
    // Default 0 = commit on pointerdown (SortableJS parity). Apps where a
    // plain click has its own meaning should pass a few px so clicks don't
    // churn a full drag start/teardown (ghost, placeholder, hidden items) —
    // native HTML5 drags only ever start after real movement. The default
    // stays 0 because Firefox under synthesized input (Playwright) delivers
    // pointermove with coordinates frozen at the pointerdown position, so a
    // nonzero default would make drags impossible to automate there.
    this._fallbackTolerance = options?.fallbackTolerance ?? 0
    this._fallbackOffsetX = options?.fallbackOffsetX ?? 0
    this._fallbackOffsetY = options?.fallbackOffsetY ?? 0

    // Initialize visual customization options
    this._dragoverBubble = options?.dragoverBubble ?? false
    this._dropBubble = options?.dropBubble ?? false
    this._removeCloneOnHide = options?.removeCloneOnHide ?? true
    this._emptyInsertThreshold = options?.emptyInsertThreshold ?? 5
    this._hitArea = options?.hitArea

    // Initialize other options
    this.preventOnFilter = options?.preventOnFilter ?? true
    this._dataIdAttr = options?.dataIdAttr ?? 'data-id'
    this._setData = options?.setData
    this._onMove = options?.onMove
    this.controlled = options?.controlled ?? false
    this.sort = options?.sort ?? true
    this.multiSelect = options?.multiSelect ?? false
    this.duplicateKey = options?.duplicateKey

    // Initialize ghost manager with classes
    this.ghostManager = new GhostManager(
      options?.ghostClass,
      options?.chosenClass,
      options?.dragClass
    )

    // Initialize selection manager
    this._selectionManager = new SelectionManager(
      this.zone.element,
      this.events,
      {
        selectedClass: options?.selectedClass,
        focusClass: options?.focusClass,
        multiSelect: options?.multiSelect,
        draggable: this.draggable,
      }
    )

    // Initialize keyboard manager if accessibility is enabled
    this.keyboardManager = new KeyboardManager(
      this.zone.element,
      this.zone,
      this._selectionManager,
      this.events,
      this.groupManager.getName(),
      {
        deselectOnClickOutside: options?.deselectOnClickOutside,
        multiDrag: options?.multiSelect,
        multiDragKey: options?.multiDragKey,
        handle: this.handle,
        controlled: this.controlled,
        ghostManager: this.ghostManager,
        draggable: this.draggable,
        dataIdAttr: this._dataIdAttr,
      }
    )
  }

  /** Attach event listeners */
  public attach(): void {
    const el = this.zone.element
    // HTML5 drag events — skipped entirely when `forceFallback: true`. In
    // fallback mode the pointer pipeline below is the only drag code path,
    // mirroring legacy Sortable's `forceFallback` semantics.
    if (!this._forceFallback) {
      el.addEventListener('dragstart', this.onDragStart)
      el.addEventListener('dragover', this.onDragOver)
      el.addEventListener('drop', this.onDrop)
      el.addEventListener('dragend', this.onDragEnd)
      el.addEventListener('dragenter', this.onDragEnter)
      el.addEventListener('dragleave', this.onDragLeave)
    }

    // Pointer events for modern touch/pen/mouse support
    el.addEventListener('pointerdown', this.onPointerDown)
    // Note: pointermove and pointerup are attached to document in onPointerDown

    // Attach accessibility features
    if (this.enableAccessibility) {
      this.keyboardManager.attach()
    }

    // Setup draggable items based on the draggable selector
    this.updateDraggableItems()
  }

  /** Detach event listeners */
  public detach(): void {
    // Restore original touch-action values
    this.originalTouchActions.forEach((originalValue, element) => {
      element.style.touchAction = originalValue
    })
    this.originalTouchActions.clear()

    const el = this.zone.element
    // Mirror `attach()` — only remove HTML5 listeners we actually registered.
    if (!this._forceFallback) {
      el.removeEventListener('dragstart', this.onDragStart)
      el.removeEventListener('dragover', this.onDragOver)
      el.removeEventListener('drop', this.onDrop)
      el.removeEventListener('dragend', this.onDragEnd)
      el.removeEventListener('dragenter', this.onDragEnter)
      el.removeEventListener('dragleave', this.onDragLeave)
    }

    // Remove pointer events
    el.removeEventListener('pointerdown', this.onPointerDown)

    // A pointer drag in flight registers pointermove/pointerup/pointercancel/
    // scroll on `document`, and those are normally unbound by onPointerUp. If
    // we are detached mid-drag — a React unmount, or `option()` rebuilding the
    // DragManager — that handler never runs for this instance, leaving an
    // orphan bound to `document` that goes on reordering lists (including
    // newly created ones) on every subsequent pointermove.
    //
    // Cleanup is non-reverting on purpose: it unbinds and clears state without
    // moving DOM, so teardown stays behaviourally neutral. Not passing
    // `isDrop` is what keeps that promise for `duplicateKey` — a mid-drag
    // destroy must not materialize a copy or fire `clone`.
    if (this.isPointerDragging) {
      // Drop any pending scroll-replay frame (#134) BEFORE cleanup: the
      // flush in cleanupPointerDrag re-resolves the drop target and moves
      // DOM, which teardown must not do.
      if (this.replayFrame !== null) {
        window.cancelAnimationFrame(this.replayFrame)
        this.replayFrame = null
      }
      this.cleanupPointerDrag()
    }

    // The native pipeline needs the same treatment, and the `dragend`
    // listener has just been removed above — so nothing else will ever end
    // this drag. Detaching mid-native-drag happens routinely: a React
    // unmount, `destroy()`, or any `option()` call that rebuilds the manager.
    if (this.isNativeDragging) {
      this.cleanupNativeDrag()
    }

    // Cancel any pending drag delay
    this.cancelDragDelay()
    document.removeEventListener('pointermove', this.onPointerMoveBeforeDrag)
    // Tear down any in-flight fallback-tolerance capture phase (PR3 #29)
    if (this.pointerCaptureTarget) this.teardownCapturePhase()

    // Detach accessibility features
    if (this.enableAccessibility) {
      this.keyboardManager.detach()
      this._selectionManager.destroy()
    }

    // Unregister from global registry
    dragManagerRegistry.delete(this.zone.element)
  }

  private onDragStart = (e: DragEvent): void => {
    // If pointer-based drag is already active, prevent HTML5 drag from interfering
    if (this.isPointerDragging) {
      e.preventDefault()
      return
    }

    // A second `dragstart` with one already in flight means the first never
    // ended — a drag some other listener cancelled fires no `dragend`. Tear it
    // down rather than clobbering its state below, which would strand its
    // placeholder, its chosen/drag classes and its multi-drag marks with
    // nothing left pointing at them. Self-healing on purpose: refusing the new
    // drag instead would wedge the instance for good if the flag ever leaked.
    if (this.isNativeDragging) this.cleanupNativeDrag()

    // Touch must use the pointer pipeline — HTML5 drag-and-drop has no mobile
    // support at all.
    //
    // Without `nativeDrag` the test is the crude one: any touch-CAPABLE device
    // refuses native drags. Under `nativeDrag` that is too blunt — a laptop
    // with a touchscreen reports `maxTouchPoints > 0` and would silently lose
    // the native path for its mouse too. Ask what actually started this
    // gesture instead, and fall back to the capability test when nothing has
    // pressed yet (a drag begun from the keyboard, or a synthetic dispatch).
    const touchInitiated = this._nativeDrag
      ? this.lastPointerDownType === 'touch' ||
        // Nothing has pressed this zone: a programmatic dispatch, or a child
        // that swallowed `pointerdown`. Fall back to the capability test —
        // on a touch device that is the only safe answer, and letting it
        // through would start a native drag on a platform with no HTML5 DnD
        // and usually no `dragend` to end it.
        (this.lastPointerDownType === '' && navigator.maxTouchPoints > 0)
      : navigator.maxTouchPoints > 0
    if (touchInitiated) {
      e.preventDefault()
      return
    }

    // Find the closest draggable item
    const draggableSelector = this.draggable || '.sortable-item'
    const target = targetElement(e)?.closest(draggableSelector) as HTMLElement
    if (!target || target.parentElement !== this.zone.element) {
      // A natively draggable child that belongs to no sortable — an <img>, an
      // <a href> — would otherwise start a real drag session carrying no data
      // and no library state, which `onDragOver` then declines everywhere: the
      // user drags a browser-drawn ghost around the page and nothing can
      // accept it. So cancel that.
      //
      // But cancel ONLY then. `dragstart` bubbles, and nested zones run
      // inner-listener-first, so an inner sortable that legitimately owns this
      // drag has already registered it by the time the event reaches an outer
      // one. Cancelling here would abort that drag outright — and because a
      // cancelled `dragstart` fires no `dragend`, the inner zone would be left
      // with its placeholder and drag classes stuck on for good.
      if (!globalDragState.getActiveDrag('html5-drag')) e.preventDefault()
      return
    }

    // Check if the element is draggable
    if (!this.isDraggable(target)) {
      e.preventDefault()
      return
    }

    // Check if drag should be allowed based on handle/filter options
    if (!this.shouldAllowDrag(e, target)) {
      e.preventDefault()
      return
    }

    // Skip drag when modifier keys are held — these indicate selection intent.
    // Routed through the same predicate the pointer pipeline uses rather than
    // a raw ctrl/meta/shift test, so a configured `duplicateKey` is excluded:
    // with `duplicateKey: 'ctrl'`, ctrl is a duplicate gesture and must be
    // allowed to start a drag, not read as a selection click.
    if (this.isSelectionModifierHeld(e)) {
      e.preventDefault()
      return
    }

    this.startIndex = this.zone.getIndex(target)

    // Multi-drag, matching `startPointerDrag`: dragging an already-selected
    // item drags the whole selection; dragging an unselected one drags just
    // it and leaves the selection alone, because selecting is an explicit
    // gesture and not a side effect of dragging. DOM order, not click order,
    // so a block selected out of visual order still lands in visual order.
    this.draggedItems = [target]
    if (this._selectionManager.isSelected(target)) {
      this.draggedItems = this._selectionManager
        .getSelected()
        .sort((a, b) => this.zone.getIndex(a) - this.zone.getIndex(b))
    }
    for (const item of this.draggedItems) {
      if (item !== target) item.classList.add('sortable-multi-drag-source')
    }

    // Where within the item the user grabbed it, plus the item's size at
    // dragstart (its live rect later reflects cross-zone parking). Feeds the
    // synthesized moving rect in `html5DragRect` (#130). Only capture from
    // usable coordinates — a coordless dragstart (plain `Event`, or the
    // (0, 0) synthetic convention) would poison the origin with NaN and
    // freeze the gate for the whole drag; leaving it null makes the gate
    // fall back to the item-rect measurement instead.
    const startRect = target.getBoundingClientRect()
    this.html5GrabOrigin = hasUsableCoords(e)
      ? {
          grabX: e.clientX - startRect.left,
          grabY: e.clientY - startRect.top,
          width: startRect.width,
          height: startRect.height,
        }
      : null

    // Register with global drag state using HTML5 drag API as ID
    const dragId = 'html5-drag'
    // Set before anything can ask `currentDragId()` — `syncDuplicate` below
    // reads it to decide which pipeline's key to use.
    this.isNativeDragging = true
    this.nativeDragAnchor = target
    globalDragState.startDrag(
      dragId,
      this.draggedItems,
      this.zone.element,
      this,
      this.groupManager.getName(),
      this.draggedItems.map((item) => this.zone.getIndex(item)),
      this.events,
      this.controlled
    )

    const evt: SortableEvent = {
      item: target,
      items: this.draggedItems,
      from: this.zone.element,
      to: this.zone.element,
      oldIndex: this.startIndex,
      newIndex: this.startIndex,
    }
    // Emit choose event first
    this.events.emit('choose', evt)

    // Create ghost element (but for HTML5 drag, we'll use it as a placeholder)
    // The actual dragging visual is handled by the browser
    const placeholder = this.ghostManager.createPlaceholder(target, {
      dataIdAttr: this._dataIdAttr,
    })
    // Insert placeholder where the item was
    target.parentElement?.insertBefore(placeholder, target)

    // Apply chosen class to the dragged element
    target.classList.add(this.ghostManager.getChosenClass())
    // A multi-item drag gets the stacked visual — layered shadow plus a count
    // badge — the same one the pointer pipeline has always drawn. Handing it
    // to `setDragImage` below is what makes it survive into a native drag,
    // where the browser, not this library, paints the moving visual.
    const ghost =
      this.draggedItems.length > 1
        ? this.ghostManager.createStackedGhost(
            target,
            this.draggedItems.length,
            e
          )
        : this.ghostManager.createGhost(target, e)

    // Unconditional, and outside the `dataTransfer` branch on purpose: the
    // ghost exists only to be snapshotted, so it must be dropped even on the
    // paths that never get as far as snapshotting it. Left inside, a
    // `dragstart` with no `dataTransfer` parked a visible clone at the grab
    // point for the length of the drag. Passing no element, because
    // `destroyGhost(target)` would strip the chosen and drag classes that
    // must stay on until `dragend`.
    window.setTimeout(() => this.ghostManager.destroyGhost(), 0)

    if (e.dataTransfer && ghost) {
      // The browser snapshots the drag image synchronously here, and it will
      // not snapshot a `display: none`, `visibility: hidden`, or detached
      // element — which is why the ghost used to be hidden and the browser
      // left to draw the item itself. Park it offscreen instead: still
      // rendered, still in the document, never visible. `createGhost` already
      // positions it `fixed`, so moving it is a single write.
      ghost.style.left = '-10000px'
      ghost.style.top = '0px'

      // Set drag data — use custom setData if provided, otherwise default
      if (this._setData) {
        this._setData(e.dataTransfer, target)
      } else {
        e.dataTransfer.setData('text/plain', '')
      }
      // `copyMove` is what lets the browser show a copy affordance when the
      // duplicate modifier goes down mid-drag; `dropEffect` on each `dragover`
      // then picks between the two.
      e.dataTransfer.effectAllowed = this.duplicateKey ? 'copyMove' : 'move'

      // Optional call on purpose: `setDragImage` is absent from the
      // `DataTransfer` stubs the unit suite dispatches with, and on a real
      // `DataTransfer` it is always present.
      const origin = this.html5GrabOrigin
      e.dataTransfer.setDragImage?.(
        ghost,
        origin ? origin.grabX : ghost.offsetWidth / 2,
        origin ? origin.grabY : ghost.offsetHeight / 2
      )

      // Apply drag class to the original element
      target.classList.add(this.ghostManager.getDragClass())
    }

    // Live-track the configured duplicateKey for the rest of this drag, the
    // same way the pointer pipeline does. `dragover` carries modifier flags on
    // its own, but only while the pointer moves — the key listeners are what
    // make a press or release register with the cursor held still.
    if (this.duplicateKey) {
      document.addEventListener('keydown', this.onDuplicateKeyChange)
      document.addEventListener('keyup', this.onDuplicateKeyChange)
      this.syncDuplicate(e)
    }

    // Then emit start event
    this.events.emit('start', evt)
  }

  /**
   * Calculate if swap should occur based on overlap (only if threshold is set).
   *
   * `visible` is the item list used to MEASURE the layout axis. Trusting the
   * `direction` option alone doesn't work: it defaults to `'vertical'` and is
   * never auto-detected, so on a row or grid every item shares the same
   * top/bottom and vertical overlap is always ~1.0 — which makes
   * `swapThreshold` a no-op and, with `invertSwap`, blocks every reorder for
   * the whole drag. `detectHorizontalLayout` measures the real axis and falls
   * back to the `direction` option only when it can't (zero-size rects).
   *
   * Returns `true` (fail OPEN) when the target has no measurable extent along
   * the axis — a threshold that can't be evaluated must not silently behave
   * like a threshold that wasn't met, which would freeze the drag with no
   * signal. Reachable with unlaid-out or `display: none` elements, and in
   * jsdom, where every rect is zero-size.
   */
  private shouldSwap(
    dragRect: DOMRect,
    targetRect: DOMRect,
    visible: HTMLElement[]
  ): boolean {
    // If no threshold is set, always allow swap (legacy behavior)
    if (this.swapThreshold === undefined) {
      return true
    }

    // Calculate overlap percentage along the measured layout axis
    let overlap: number
    if (!this.detectHorizontalLayout(visible)) {
      if (targetRect.height <= 0) return true
      const overlapHeight =
        Math.min(dragRect.bottom, targetRect.bottom) -
        Math.max(dragRect.top, targetRect.top)
      overlap = Math.max(0, overlapHeight) / targetRect.height
    } else {
      if (targetRect.width <= 0) return true
      const overlapWidth =
        Math.min(dragRect.right, targetRect.right) -
        Math.max(dragRect.left, targetRect.left)
      overlap = Math.max(0, overlapWidth) / targetRect.width
    }

    // Apply swap threshold logic
    let threshold = this.swapThreshold
    if (this.invertSwap) {
      // In inverted mode, swap occurs when overlap is less than the threshold
      threshold = this.invertedSwapThreshold ?? this.swapThreshold
      return overlap < threshold
    }

    // Normal mode: swap when overlap exceeds threshold
    return overlap >= threshold
  }

  /**
   * Moving rect for the swap-threshold gate during a native HTML5 drag
   * (#130). The dragged item keeps its original DOM slot until drop, so its
   * own rect never overlaps a sibling (adjacent rects touch; the rest clamp
   * to 0) — any `swapThreshold > 0` would fail the gate on every dragover,
   * and `invertSwap` would swap on every hover. The ghost is no substitute:
   * `onDragStart` sets it `display: none` (the browser draws its own drag
   * image) and `updateGhostPosition` never runs on this pipeline, so its
   * rect is zero-size and frozen. Instead, synthesize the rect the ghost
   * would have: position = the event's clientX/Y minus the grab offset
   * captured at dragstart, size = the item's rect at dragstart.
   *
   * Returns null (caller falls back to the old measurement) when the active
   * drag isn't the HTML5 one or the event has no usable coordinates —
   * (0, 0) means "synthetic event", same convention as
   * `controlledInsertAfter`.
   */
  private html5DragRect(e: Event, activeDrag: ActiveDrag): DOMRect | null {
    if (activeDrag.id !== 'html5-drag') return null
    // TS private access across instances of the same class is permitted by
    // design; the origin lives on the SOURCE manager, `this` may be a target.
    const origin = (activeDrag.fromDragManager as DragManager).html5GrabOrigin
    if (!origin) return null
    const pt = e as MouseEvent
    // The fourth site sharing the (0,0) sentinel, and the one the helper's
    // own comment names as the harm — a trusted corner drag losing its
    // synthesized rect here is exactly what freezes sorting under
    // `swapThreshold`.
    if (!hasUsableCoords(pt)) return null
    return new DOMRect(
      pt.clientX - origin.grabX,
      pt.clientY - origin.grabY,
      origin.width,
      origin.height
    )
  }

  /**
   * Notify all `move` subscribers (event-system channel, notification only)
   * and invoke the `onMove` option (cancellation / override channel).
   * Returns the option's return value verbatim so the caller can branch on
   * it: `false` (cancel), `-1` (force before related), `1` (force after
   * related), or `true` / `void` (proceed). See #33.
   */
  private dispatchMove(
    moveEvent: MoveEvent,
    originalEvent: Event
  ): boolean | -1 | 1 | void {
    // Side-channel notification — never cancels, never overrides.
    this.events.emit('move', moveEvent)
    // Option callback — the cancellation / override contract lives here.
    return this._onMove?.(moveEvent, originalEvent)
  }

  /**
   * Controlled-mode move handling, shared by both pipelines (HTML5 dragover
   * and pointer move). Only the placeholder travels; consumer-owned nodes
   * are never structurally moved. `onMove` cancellation/override semantics
   * are preserved (dispatched on the SOURCE sortable's options, legacy
   * parity). Both pipelines emit the same sort/update/change set (#121).
   * The one remaining per-pipeline difference:
   *
   * - `commitPending`  — the pointer pipeline commits pending live
   *   (pointerup IS the drop); the HTML5 pipeline commits only in onDrop
   *   so a cancelled drag (dragend without drop) reports a no-op.
   */
  /**
   * Insert-after decision for controlled placement. Real pointer
   * coordinates beat DOM order: the placeholder goes after `over` when the
   * cursor is past `over`'s midpoint along the layout axis. This is stable
   * under repeated events (same cursor → same answer), which the previous
   * DOM-order heuristic wasn't — placeholder and `over` swap relative DOM
   * order after each move, so hovering one item oscillated. It also makes
   * wrapping grids work: the hovered item's row decides, per axis.
   *
   * Falls back to DOM order when the event has no usable coordinates or
   * rects are zero-size (jsdom, synthetic events): moving toward a later
   * sibling inserts after it.
   */
  private controlledInsertAfter(
    e: Event,
    over: HTMLElement,
    placeholder: HTMLElement,
    visible: HTMLElement[]
  ): boolean {
    const pt = e as MouseEvent
    if (hasUsableCoords(pt)) {
      const rect = over.getBoundingClientRect()
      if (rect.width > 0 || rect.height > 0) {
        return this.detectHorizontalLayout(visible)
          ? pt.clientX > rect.left + rect.width / 2
          : pt.clientY > rect.top + rect.height / 2
      }
    }
    // DOM-order fallback is only meaningful when the placeholder already
    // lives in `over`'s list; across lists (zone enter) default to "before".
    if (placeholder.parentElement !== over.parentElement) return false
    return !!(
      placeholder.compareDocumentPosition(over) &
      Node.DOCUMENT_POSITION_FOLLOWING
    )
  }

  /**
   * Layout-axis detection from the first two visible items: tops within
   * half an item height of each other → items flow in a row (horizontal or
   * wrapping grid). Falls back to the `direction` option when there aren't
   * two measurable items.
   */
  private detectHorizontalLayout(visible: HTMLElement[]): boolean {
    if (visible.length >= 2) {
      const a = visible[0].getBoundingClientRect()
      const b = visible[1].getBoundingClientRect()
      if (a.height > 0 || a.width > 0) {
        return Math.abs(a.top - b.top) < Math.max(a.height, b.height) / 2
      }
    }
    return this.direction === 'horizontal'
  }

  /**
   * Nearest-end anchor for a no-sibling zone entry (#126): true when the
   * pointer sits before the zone's start edge (left for a row, top for a
   * column) → insert at index 0; false → append. Only differs from a plain
   * append when the pointer is OUTSIDE the zone's own rect, which is exactly
   * the `hitArea`-resolved case — for an empty zone or a pointer inside the
   * zone's own area both branches collapse to the same position.
   */
  private insertAtStartOfZone(
    e: Event,
    zoneEl: HTMLElement,
    visible: HTMLElement[]
  ): boolean {
    const pt = e as MouseEvent
    // Same coordinate gate as `controlledInsertAfter` — otherwise a vertical
    // zone would read an undefined/0 `clientY` and misplace.
    if (!hasUsableCoords(pt)) return false
    const rect = zoneEl.getBoundingClientRect()
    return this.detectHorizontalLayout(visible)
      ? pt.clientX < rect.left
      : pt.clientY < rect.top
  }

  private handleControlledMove(
    e: Event,
    over: HTMLElement | null,
    targetManager: DragManager,
    activeDrag: ActiveDrag,
    opts: { commitPending: boolean }
  ): void {
    const sourceManager = activeDrag.fromDragManager as DragManager
    const placeholder = sourceManager.ghostManager.getPlaceholderElement()
    if (!placeholder) return

    const targetZone = targetManager.zone
    const targetZoneElement = targetZone.element
    if (targetZone.isAnimating) {
      this.deferUntilSettled(targetZone, e)
      return
    }
    this.markResolved(e)

    const items = activeDrag.items
    const overIsValid =
      over !== null && !items.includes(over) && over !== placeholder

    if (placeholder.parentElement !== targetZoneElement) {
      // ── Entering this zone (cross-zone, or returning to the source) ──
      if (
        targetZoneElement !== activeDrag.fromZone &&
        !globalDragState.canAcceptDrop(
          activeDrag.id,
          targetManager.groupManager.getName()
        )
      ) {
        return
      }
      globalDragState.setPutTarget(
        activeDrag.id,
        targetZoneElement,
        targetManager,
        targetManager.groupManager.getName()
      )

      const hasSibling = overIsValid && over.parentElement === targetZoneElement
      const related: HTMLElement = hasSibling && over ? over : targetZoneElement
      const visible = targetZone.getVisibleItems(items)
      // No hovered sibling: the pointer is in the zone's own empty area or was
      // routed here from a surrounding `hitArea` region (#126). Insert at the
      // nearest end — index 0 when the pointer is before the zone's start
      // edge, else append (unchanged for the in-zone/empty cases).
      const atStart =
        !hasSibling && this.insertAtStartOfZone(e, targetZoneElement, visible)
      // Which side of the hovered sibling the cursor is on decides the
      // insert side; hovering empty container space appends at the end.
      const enterAfter =
        hasSibling && over
          ? this.controlledInsertAfter(e, over, placeholder, visible)
          : false
      const overIdx =
        hasSibling && over
          ? visible.indexOf(over)
          : atStart
            ? 0
            : visible.length
      if (overIdx === -1) return
      const newIndex = overIdx + (enterAfter ? 1 : 0)

      const moveEvent: MoveEvent = {
        item: items[0],
        items,
        from: activeDrag.fromZone,
        to: targetZoneElement,
        oldIndex: activeDrag.startIndices[0],
        newIndex,
        related,
        willInsertAfter: enterAfter,
        draggedRect: placeholder.getBoundingClientRect(),
        targetRect: related.getBoundingClientRect(),
      }
      const moveResult = sourceManager.dispatchMove(moveEvent, e)
      if (moveResult === false) return

      // `onMove` return value overrides the cursor-derived side (legacy
      // contract: 1 forces after, -1 forces before).
      const insertAfter =
        moveResult === 1 ? true : moveResult === -1 ? false : enterAfter
      let insertRef: Node | null = atStart && visible.length ? visible[0] : null
      let index = atStart ? 0 : visible.length
      if (hasSibling && over) {
        insertRef = insertAfter ? over.nextSibling : over
        index = visible.indexOf(over) + (insertAfter ? 1 : 0)
      }
      targetZone.insertWithAnimation(placeholder, insertRef)
      if (opts.commitPending) {
        globalDragState.setPending(activeDrag.id, {
          zone: targetZoneElement,
          index,
        })
      }
      return
    }

    // ── Reorder within the placeholder's current zone ──
    if (!overIsValid || !over || over.parentElement !== targetZoneElement) {
      return
    }
    // `sort: false` on the zone the placeholder is CURRENTLY in blocks
    // further repositioning inside it (#75) — it does not affect the entry
    // above, which is a cross-zone `put`, not a same-zone sort.
    if (!targetManager.sort) return

    const visible = targetZone.getVisibleItems(items)
    const overIdx = visible.indexOf(over)
    if (overIdx === -1) return
    const oldIdx = targetZone.getControlledIndex(placeholder, items)

    // Overlap gate. Pointer pipeline: the cursor-following ghost is the
    // moving visual. HTML5 pipeline: that ghost is `display: none` (browser
    // draws its own drag image) and never repositioned, so measure the rect
    // synthesized from the drag cursor instead (#130).
    const movingRect =
      this.html5DragRect(e, activeDrag) ??
      (
        sourceManager.ghostManager.getGhostElement() ?? placeholder
      ).getBoundingClientRect()
    const overRect = over.getBoundingClientRect()
    const naturalAfter = this.controlledInsertAfter(
      e,
      over,
      placeholder,
      visible
    )
    if (!this.shouldSwap(movingRect, overRect, visible)) {
      return
    }

    const moveEvent: MoveEvent = {
      item: items[0],
      items,
      from: targetZoneElement,
      to: targetZoneElement,
      oldIndex: oldIdx,
      newIndex: overIdx + (naturalAfter ? 1 : 0),
      related: over,
      willInsertAfter: naturalAfter,
      draggedRect: placeholder.getBoundingClientRect(),
      targetRect: overRect,
    }
    const moveResult = sourceManager.dispatchMove(moveEvent, e)
    if (moveResult === false) return

    const insertAfter =
      moveResult === 1 ? true : moveResult === -1 ? false : naturalAfter
    const newIndex = overIdx + (insertAfter ? 1 : 0)
    if (newIndex === oldIdx) return

    targetZone.insertWithAnimation(
      placeholder,
      insertAfter ? over.nextSibling : over
    )
    if (opts.commitPending) {
      globalDragState.setPending(activeDrag.id, {
        zone: targetZoneElement,
        index: newIndex,
      })
    }

    const evt = {
      item: items[0],
      items,
      from: targetZoneElement,
      to: targetZoneElement,
      oldIndex: oldIdx,
      newIndex,
    }
    // Both pipelines: sort always, update/change on the source list (#121).
    targetManager.events.emit('sort', evt)
    if (activeDrag.fromZone === targetZoneElement) {
      targetManager.events.emit('update', evt)
      targetManager.events.emit('change', evt)
    }
  }

  private onDragOver = (e: DragEvent): void => {
    // Claim the event only for a drag this library actually started.
    //
    // `preventDefault` on `dragover` is what marks an element as a valid drop
    // target, and `stopPropagation` hides the event from everything above.
    // Doing either unconditionally means a sortable zone swallows every
    // foreign drag that crosses it — a file dragged in from the desktop, a
    // drag from another window, a drag from a plain `draggable` element the
    // consumer owns — and the consumer's own `drop` handler never fires.
    //
    // That was invisible while the native pipeline was unreachable. With
    // `nativeDrag` (#165) the cross-window and drop-from-OS cases are the
    // whole point, so the ownership test has to come first.
    const dragId = 'html5-drag'
    if (!globalDragState.canAcceptDrop(dragId, this.groupManager.getName())) {
      return
    }

    const activeDrag = globalDragState.getActiveDrag(dragId)
    if (!activeDrag) return

    e.preventDefault()
    // Stop the event from bubbling to ancestor sortables unless the user
    // opted into nested-sortable propagation via `dragoverBubble: true`.
    if (!this._dragoverBubble) e.stopPropagation()

    // Keep duplicate mode live, and report it to the OS. Routed through the
    // SOURCE manager: `this` may be the zone being dragged over, whose own
    // `duplicateKey` can differ from the one the drag started under — the same
    // reason `dispatchMove` re-routes.
    const sourceManager = activeDrag.fromDragManager as DragManager
    if (sourceManager.duplicateKey) sourceManager.syncDuplicate(e)

    // The drag cursor during a native session is the browser's, drawn from
    // `dropEffect` — CSS `cursor` is ignored outright, so this is the only
    // affordance this pipeline has. A consumer's `setDragCursor` override
    // wins; otherwise duplicate mode decides.
    const override = overrideDropEffect()
    if (e.dataTransfer && (override || sourceManager.duplicateKey)) {
      e.dataTransfer.dropEffect =
        override ?? (activeDrag.duplicate ? 'copy' : 'move')
    }

    // Ensure put target is set for cross-zone operations (in case onDragEnter wasn't called)
    const isDifferentZone =
      activeDrag.items[0].parentElement !== this.zone.element
    if (isDifferentZone) {
      globalDragState.setPutTarget(
        dragId,
        this.zone.element,
        this,
        this.groupManager.getName()
      )
    }

    const originalItem = activeDrag.items[0]
    // Determine which item to use for positioning (original or clone)
    let dragItem = originalItem
    if (
      activeDrag.pullMode === 'clone' &&
      activeDrag.clones?.[0] &&
      activeDrag.clones[0].parentElement === this.zone.element
    ) {
      dragItem = activeDrag.clones[0]
    }

    const overEl = targetElement(e)?.closest(this.draggable)
    const over: HTMLElement | null =
      overEl instanceof HTMLElement ? overEl : null

    if (this.controlled) {
      // Controlled mode: only the placeholder travels. Mid-drag events fire
      // (sort/update/change) but pending is only committed in onDrop — a
      // dragend without a drop must not commit intent.
      this.handleControlledMove(e, over, this, activeDrag, {
        commitPending: false,
      })
      return
    }

    // Handle cross-zone dragging
    if (originalItem.parentElement !== this.zone.element) {
      // Check if this is a clone operation
      let itemToInsert = originalItem
      // Everything travelling with this drag, not just the anchor. A
      // multi-item cross-zone drag used to insert the anchor alone and strand
      // the rest in the source list, while the end events still reported all
      // of them — so a consumer syncing off those events moved N items in
      // their model and one in the DOM.
      let itemsToInsert: HTMLElement[] = activeDrag.items
      if (activeDrag.pullMode === 'clone' && activeDrag.clones?.[0]) {
        // Use the clone for display in the target zone
        itemToInsert = activeDrag.clones[0]
        itemsToInsert = activeDrag.clones
        dragItem = itemToInsert // Update reference for subsequent operations
      }

      // Move item (or clone) to this zone if not already here. Gate the
      // `onMove` dispatch on the SAME condition that triggers the actual
      // DOM mutation — otherwise clone mode (where `originalItem.parentElement`
      // stays != target indefinitely) would re-fire `onMove` on every
      // dragover even when no insertion happens. See #60.
      if (itemToInsert.parentElement !== this.zone.element) {
        const sourceParent = originalItem.parentElement
        if (!sourceParent) {
          // Architectural invariant violated — the item has been detached
          // from any source container before cross-zone dispatch. Don't
          // synthesize a fake `from`; bail loudly so the bug is visible.
          // See #60 (HTML5 cross-zone enter).
          // eslint-disable-next-line no-console
          console.warn(
            '[resortable] cross-zone onMove skipped: source parent is null'
          )
          return
        }

        // Mirror legacy parity (`Sortable.js:1789`): when there's no sibling
        // under the pointer the related field falls back to the target
        // container itself — NOT null. The `MoveEvent.related: HTMLElement`
        // type narrows correctly because `this.zone.element` is HTMLElement.
        const related: HTMLElement = over ?? this.zone.element
        const hasSibling = over !== null

        // `newIndex` mirrors where the item would land in the target. With
        // a sibling under the pointer that's the sibling's index; without
        // one we appendChild → end of the draggables list.
        const targetDraggables = this.zone.getItems()
        const newIndex = hasSibling
          ? targetDraggables.indexOf(over)
          : targetDraggables.length
        const oldIndex = activeDrag.fromZone
          ? Array.from(activeDrag.fromZone.children).indexOf(originalItem)
          : -1

        const draggedRect = dragItem.getBoundingClientRect()
        const targetRect = hasSibling
          ? over.getBoundingClientRect()
          : this.zone.element.getBoundingClientRect()

        // Cross-zone enter is "insert at end" without a sibling (appendChild)
        // — legacy sets `willInsertAfter: false` when related === container.
        const willInsertAfter = false

        // Multi-item batching: dispatch ONCE with all items (#60). Either
        // insert them all (proceed) or skip the entire batch (false).
        const moveEvent: MoveEvent = {
          item: originalItem,
          items: activeDrag.items,
          from: sourceParent,
          to: this.zone.element,
          oldIndex,
          newIndex,
          related,
          willInsertAfter,
          draggedRect,
          targetRect,
        }

        // Legacy parity (`Sortable.js:1772`): cross-zone `onMove` is invoked
        // on the SOURCE Sortable's options, NOT the target's. Each zone has
        // its own dragover listener, so `this` here is the TARGET — re-route
        // through `activeDrag.fromDragManager` to match legacy semantics
        // (and to surface the `'move'` side-channel on the source's event
        // system). The pointer pipeline doesn't need this fix because its
        // pointermove listener lives on `document` attached by the source.
        // TS private-modifier access across instances of the same class is
        // permitted by design — no visibility widening required.
        const sourceManager = activeDrag.fromDragManager as DragManager
        const moveResult = sourceManager.dispatchMove(moveEvent, e)
        if (moveResult === false) {
          // Cancelled — leave the item in the source zone for this tick.
          return
        }

        // `-1` / `1` override: place the items before / after the sibling
        // when there is one. With no sibling (related === container) the
        // override has no meaningful side, so we fall through to appendChild.
        // Inserted in order against a fixed anchor, which preserves the run's
        // relative order for a multi-item drag.
        const anchor =
          hasSibling && moveResult === -1
            ? over
            : hasSibling && moveResult === 1
              ? over.nextSibling
              : null
        for (const item of itemsToInsert) {
          if (anchor) this.zone.element.insertBefore(item, anchor)
          else this.zone.element.appendChild(item)
        }
      }
    }

    if (
      !(over instanceof HTMLElement) ||
      over === dragItem ||
      over.parentElement !== this.zone.element
    ) {
      return
    }
    // `sort: false` blocks reordering WITHIN this zone (#75). The cross-zone
    // insertion above (a `put`) already happened and is unaffected.
    if (!this.sort) return

    const overIndex = this.zone.getIndex(over)
    const dragIndex = this.zone.getIndex(dragItem)
    if (overIndex === dragIndex) return

    // Swap-threshold gate (#130). `dragItem` keeps its DOM slot until drop,
    // so its own rect never overlaps a sibling — gate on a rect synthesized
    // from the drag cursor instead (see `html5DragRect`). The item-rect
    // fallback only applies to synthetic events without coordinates, where
    // the gate degrades to its pre-fix behavior.
    const dragRect =
      this.html5DragRect(e, activeDrag) ?? dragItem.getBoundingClientRect()
    const targetRect = over.getBoundingClientRect()

    if (!this.shouldSwap(dragRect, targetRect, this.zone.getItems())) {
      return // Don't swap if threshold not met
    }

    // Natural insertion direction — dragging downwards inserts after the
    // related item; dragging upwards inserts before.
    const naturalAfter = dragIndex < overIndex

    // Create MoveEvent for onMove callback (always use original item for events)
    const moveEvent: MoveEvent = {
      item: originalItem,
      items: [originalItem],
      from: this.zone.element,
      to: this.zone.element,
      oldIndex: dragIndex,
      newIndex: overIndex,
      related: over,
      willInsertAfter: naturalAfter,
      draggedRect: dragRect,
      targetRect,
    }

    // Dispatch move — emits the `'move'` channel (notification) AND invokes
    // the `onMove` option (cancellation / override). Performed BEFORE any
    // placeholder mutation so `false` is a true no-op for this tick. See #33.
    const moveResult = this.dispatchMove(moveEvent, e)
    if (moveResult === false) {
      // Cancelled — skip placeholder move + sort/update/change emissions.
      return
    }

    // Honor `-1` / `1` override — force the insertion side relative to the
    // related item, regardless of the natural drag direction.
    const insertAfter =
      moveResult === 1 ? true : moveResult === -1 ? false : naturalAfter

    // Update placeholder position to reflect the (possibly overridden)
    // insertion point. Hoisted to AFTER dispatchMove so cancellation is
    // observable (no DOM mutation when onMove returns false).
    //
    // Read off the SOURCE manager: `GhostManager` is per instance and the
    // placeholder was created by whichever zone the drag started in, so
    // `this.ghostManager` has none whenever the pointer is over a different
    // zone — the placeholder would simply stop tracking on every cross-zone
    // drag. Only reachable now that native drags can run.
    const placeholder = (
      activeDrag.fromDragManager as DragManager
    ).ghostManager.getPlaceholderElement()
    if (placeholder) {
      if (insertAfter) {
        over.parentElement?.insertBefore(placeholder, over.nextSibling)
      } else {
        over.parentElement?.insertBefore(placeholder, over)
      }
    }

    // Don't actually move the item yet, just track where it should go
    // this.zone.move(dragItem, targetIndex) // Commented out - will do on drop

    // Emit sort event (always fired when sorting changes) - use original item for events
    this.events.emit('sort', {
      item: originalItem,
      items: [originalItem],
      from: this.zone.element,
      to: this.zone.element,
      oldIndex: dragIndex,
      newIndex: overIndex,
    })

    // Only emit update if it's within the same zone originally
    if (activeDrag.fromZone === this.zone.element) {
      this.events.emit('update', {
        item: originalItem,
        items: [originalItem],
        from: this.zone.element,
        to: this.zone.element,
        oldIndex: dragIndex,
        newIndex: overIndex,
      })

      // Emit change event when order changes within same list
      this.events.emit('change', {
        item: originalItem,
        items: [originalItem],
        from: this.zone.element,
        to: this.zone.element,
        oldIndex: dragIndex,
        newIndex: overIndex,
      })
    }
  }

  private onDrop = (e: DragEvent): void => {
    // Ownership first, exactly as in `onDragOver` — a drop this library did
    // not start belongs to the consumer, and claiming it would stop their own
    // handler ever seeing the payload. Group-aware, like its siblings: a drop
    // that bubbles to a group-INCOMPATIBLE ancestor sortable must not run the
    // move path there just because some resortable drag is in flight.
    const dragId = 'html5-drag'
    if (!globalDragState.canAcceptDrop(dragId, this.groupManager.getName())) {
      return
    }
    const activeDrag = globalDragState.getActiveDrag(dragId)
    if (!activeDrag) return

    e.preventDefault()
    // Stop the event from bubbling to ancestor sortables unless the user
    // opted into nested-sortable propagation via `dropBubble: true`.
    if (!this._dropBubble) e.stopPropagation()

    if (this.controlled) {
      // Commit the intent: record the placeholder's final position. DOM
      // cleanup + event emission happen in onDragEnd → endDrag.
      const sourceManager = activeDrag.fromDragManager as DragManager
      const placeholder = sourceManager.ghostManager.getPlaceholderElement()
      if (placeholder && placeholder.parentElement === this.zone.element) {
        globalDragState.setPending(dragId, {
          zone: this.zone.element,
          index: this.zone.getControlledIndex(placeholder, activeDrag.items),
        })
      }
      return
    }

    const originalItem = activeDrag.items[0]
    // Source manager's placeholder, for the same reason as in `onDragOver`:
    // `onDrop` runs on the zone dropped INTO, which owns no placeholder on a
    // cross-zone drag. Reading `this.ghostManager` there returned null and
    // skipped the whole placement block, so a cross-zone drop landed wherever
    // the pointer first crossed the boundary and never refined.
    const placeholder = (
      activeDrag.fromDragManager as DragManager
    ).ghostManager.getPlaceholderElement()

    if (placeholder && placeholder.parentElement === this.zone.element) {
      // Get the target index based on placeholder position
      const items = this.zone.getItems()
      const placeholderIndex = Array.from(this.zone.element.children).indexOf(
        placeholder
      )

      // Remove the placeholder
      placeholder.remove()

      // Determine which item to use (original or clone)
      let itemToPlace = originalItem
      const isDifferentZone = originalItem.parentElement !== this.zone.element
      if (
        isDifferentZone &&
        activeDrag.pullMode === 'clone' &&
        activeDrag.clones?.[0]
      ) {
        // For cross-zone clone operations, use the clone
        itemToPlace = activeDrag.clones[0]
      }

      // Now calculate where to insert the item
      const currentIndex = items.indexOf(itemToPlace)
      let targetIndex = 0

      // Count how many draggable items come before the placeholder position.
      // Every item travelling with this drag is excluded, not just the anchor:
      // the native pipeline leaves all of them in the DOM, so counting the
      // other N-1 would land the run N-1 slots too far down.
      const travelling =
        itemToPlace === originalItem ? activeDrag.items : [itemToPlace]
      const children = Array.from(this.zone.element.children)
      for (let i = 0; i < placeholderIndex && i < children.length; i++) {
        if (
          children[i].matches(this.draggable) &&
          !travelling.includes(children[i] as HTMLElement)
        ) {
          targetIndex++
        }
      }

      // A multi-item drag moves the whole run as one, preserving relative
      // order — `move` on the anchor alone would strand the rest at their
      // original indices. Clones keep the single-item path: cross-zone clone
      // pulls materialize one clone per drag today.
      const multiple =
        activeDrag.items.length > 1 && itemToPlace === originalItem

      // Perform the actual placement with animation
      if (multiple) {
        this.zone.moveMultiple(activeDrag.items, targetIndex)
      } else if (currentIndex !== targetIndex || itemToPlace !== originalItem) {
        // For clone operations, we need to handle positioning differently
        if (itemToPlace === activeDrag.clones?.[0]) {
          // For clones, use the zone's move method to position correctly
          if (currentIndex !== targetIndex) {
            this.zone.move(itemToPlace, targetIndex)
          }
        } else if (currentIndex !== targetIndex) {
          // Move existing item to new position
          this.zone.move(itemToPlace, targetIndex)
        }
      }
    }

    // A duplicate drop leaves the originals where they started and puts the
    // copy in the drop slot. This runs AFTER the move above, which is what
    // puts the item in that slot for the clone to take — the pointer pipeline
    // reaches the same state by moving during the drag instead. No-ops unless
    // the modifier was held. Routed through the source manager, which owns the
    // zone the originals must return to.
    ;(activeDrag.fromDragManager as DragManager).materializeDuplicate(
      activeDrag.items[0]
    )
  }

  private onDragEnd = (): void => {
    // `dragend` fires on the dragged ELEMENT and bubbles. A cross-zone drag
    // has already reparented that element into the target zone, so the event
    // reaches the TARGET manager's listener and never the source's — and
    // every piece of state below is source-scoped. Left unrouted, a
    // cross-zone drag permanently stranded the source's placeholder in its
    // list, its keydown/keyup listeners on `document`, and `isNativeDragging`
    // stuck true.
    const activeDrag = globalDragState.getActiveDrag('html5-drag')
    const owner =
      (activeDrag?.fromDragManager as DragManager | undefined) ?? this
    owner.cleanupNativeDrag()
  }

  /**
   * Tear down a native drag: classes, listeners, cursor and global state.
   *
   * Shared with `detach()`, which must be able to end a drag that is still in
   * flight. Every one of these outlives the manager otherwise — and the
   * `'html5-drag'` entry in particular is worse than a leak: the ownership
   * checks in `onDragOver`/`onDrop` would go on matching it, so the next
   * FOREIGN drag over any same-group zone gets claimed and run against
   * detached items. That is exactly what those checks exist to prevent.
   */
  private cleanupNativeDrag(): void {
    const dragId = 'html5-drag'
    const activeDrag = globalDragState.getActiveDrag(dragId)

    // Clean up ghost elements. The classes go on the GRABBED item, which is
    // not `items[0]` — `items` is the selection in DOM order, so grabbing the
    // last of three would otherwise strip the classes off the first and leave
    // the grabbed one styled as dragging forever.
    if (activeDrag) {
      this.ghostManager.destroy(this.nativeDragAnchor ?? activeDrag.items[0])
    }

    // Drop the dimming applied to the non-anchor items of a multi-drag.
    // Read off `draggedItems` rather than `activeDrag`, so the marks still
    // come off when the drag ended without ever registering (a `dragstart`
    // the browser cancelled).
    for (const item of this.draggedItems) {
      item.classList.remove('sortable-multi-drag-source')
    }
    this.draggedItems = []

    document.removeEventListener('keydown', this.onDuplicateKeyChange)
    document.removeEventListener('keyup', this.onDuplicateKeyChange)

    // A cursor override lives for one gesture only, so it never outlives the
    // drag that asked for it.
    this.setDragCursor(null)

    globalDragState.endDrag(dragId)
    this.isNativeDragging = false
    this.nativeDragAnchor = null
    this.startIndex = -1
    this.html5GrabOrigin = null
  }

  private onDragEnter = (e: DragEvent): void => {
    // Same ownership-first rule as `onDragOver`: claiming a foreign drag here
    // would make this zone a drop target for files and cross-window drags the
    // consumer meant to handle itself.
    const dragId = 'html5-drag'
    if (globalDragState.canAcceptDrop(dragId, this.groupManager.getName())) {
      e.preventDefault()
      globalDragState.setPutTarget(
        dragId,
        this.zone.element,
        this,
        this.groupManager.getName()
      )
    }
  }

  private onDragLeave = (e: DragEvent): void => {
    // Only clear if we're leaving the zone entirely
    if (!this.zone.element.contains(e.relatedTarget as Node)) {
      const dragId = 'html5-drag'
      globalDragState.clearPutTarget(dragId)
    }
  }

  // Pointer-based drag and drop for modern touch/pen/mouse support
  /**
   * Whether ctrl/meta/shift on this pointerdown signal selection intent
   * (Ctrl/Cmd+Click toggle, Shift+Click range) rather than drag intent, and
   * so should block a drag from starting. `alt` was never a selection
   * gesture and is never blocked here.
   *
   * When `duplicateKey` is configured and `multiSelect` is OFF, that one
   * modifier is exempted so e.g. `duplicateKey: 'ctrl'` can still start a
   * drag — the same modifier still arms duplicate mode if pressed after
   * the drag begins (`syncDuplicate`). With `multiSelect` ON, ctrl/meta/
   * shift stay selection gestures unconditionally, since they're needed
   * for toggle/range selection there.
   */
  // Takes a `MouseEvent` rather than a `PointerEvent` so both pipelines can
  // ask the same question — `DragEvent` extends `MouseEvent`, and only the
  // modifier flags are read.
  private isSelectionModifierHeld(e: MouseEvent): boolean {
    if (this.multiSelect) {
      return e.ctrlKey || e.metaKey || e.shiftKey
    }
    const selectionKeys = ['ctrl', 'meta', 'shift'] as const
    return selectionKeys.some(
      (key) => key !== this.duplicateKey && isModifierHeld(e, key)
    )
  }

  private onPointerDown = (e: PointerEvent): void => {
    // Recorded before any guard, so `onDragStart` can ask what input actually
    // began the gesture rather than what the device is capable of. `pointerdown`
    // always precedes `dragstart`.
    this.lastPointerDownType = e.pointerType

    // Find the closest draggable item
    const draggableSelector = this.draggable || '.sortable-item'
    const target = targetElement(e)?.closest(draggableSelector) as HTMLElement
    if (!target || target.parentElement !== this.zone.element) return

    // Check if the element is draggable
    if (!this.isDraggable(target)) return

    // Check if drag should be allowed based on handle/filter options.
    // preventDefault, but do NOT stopPropagation: the event must keep
    // bubbling so ancestor listeners (e.g. MarqueeSelectPlugin's lasso
    // start on a song row's empty space) still see presses that aren't
    // drag-eligible for THIS zone.
    if (!this.shouldAllowDrag(e, target)) {
      e.preventDefault()
      return
    }

    // Only start drag on primary button (left mouse or primary touch)
    if (e.button !== 0) return

    // The native pipeline owns this gesture. Return WITHOUT `preventDefault`,
    // which is the whole point: every other exit from this handler either
    // suppresses the browser's drag or starts a pointer drag that suppresses
    // it, and that is why the HTML5 listeners were unreachable (#165).
    //
    // Touch deliberately falls through to the pointer pipeline below whatever
    // `nativeDrag` says — HTML5 drag-and-drop has no mobile support. Under
    // `nativeDrag`, `updateDraggableItems` DOES mark items draggable on a
    // touch-capable device (a laptop with a touchscreen would otherwise lose
    // the native path for its mouse), so this yield and the touch-initiated
    // bail in `onDragStart` are what keep touch on the pointer pipeline.
    if (this._nativeDrag && e.pointerType !== 'touch') return

    // Skip drag when modifier keys are held — these indicate selection intent
    // (Ctrl/Cmd+Click for toggle, Shift+Click for range selection)
    if (this.isSelectionModifierHeld(e)) return

    // Ignore pen input - pen should use native drag API or be explicitly handled
    if (e.pointerType === 'pen') return

    // If there's already an active drag and this is a touch event, cancel the drag
    // This handles multi-touch scenarios where any second touch cancels dragging
    if (
      this.isPointerDragging &&
      this.activePointerId !== null &&
      e.pointerType === 'touch'
    ) {
      // Cancel the existing drag when ANY second touch is detected (primary or not)
      // This prevents accidental moves during multi-touch
      this.cleanupPointerDrag(true)
      return
    }

    // Only handle primary pointers for starting new drags
    if (!e.isPrimary) return

    // If there's already an active drag from a non-touch pointer, ignore new pointers
    if (this.isPointerDragging && this.activePointerId !== null) {
      return
    }

    // Handle delay if configured
    const isTouch = e.pointerType === 'touch'
    const effectiveDelay =
      isTouch && this.delayOnTouchOnly !== undefined
        ? this.delayOnTouchOnly
        : this.delay

    if (effectiveDelay && effectiveDelay > 0) {
      // Start delay timer
      this.startDragDelay(e, target, () => {
        // After delay, start the actual drag
        this.startPointerDrag(e, target)
      })

      // Store initial pointer position for threshold checking
      if (this.touchStartThreshold && this.touchStartThreshold > 0) {
        document.addEventListener('pointermove', this.onPointerMoveBeforeDrag)
      }

      // For touch with a delay, do NOT preventDefault — allow the browser to
      // scroll/pan normally. The drag will only start after the hold timer fires.
      // For mouse with a delay, still prevent default to avoid text selection.
      if (!isTouch) {
        e.preventDefault()
      }
    } else {
      // No delay, start drag immediately
      this.startPointerDrag(e, target)
      e.preventDefault()
    }
  }

  private onPointerMoveBeforeDrag = (e: PointerEvent): void => {
    if (!this.dragStartPosition || !this.dragStartTimer) return

    // Check if pointer moved beyond threshold
    const dx = e.clientX - this.dragStartPosition.x
    const dy = e.clientY - this.dragStartPosition.y
    const distance = Math.sqrt(dx * dx + dy * dy)

    if (this.touchStartThreshold && distance > this.touchStartThreshold) {
      // Cancel delayed drag
      this.cancelDragDelay()
      document.removeEventListener('pointermove', this.onPointerMoveBeforeDrag)
    }
  }

  /**
   * Entry point after pointerdown (and after any `delay` timer). When
   * `fallbackTolerance > 0` the drag enters a *capture* phase first: the
   * pointer is captured, but no ghost / events / global state — the drag
   * only *commits* once the pointer travels at least `fallbackTolerance`
   * pixels (Chebyshev) from the pointerdown position (legacy
   * `Sortable.js:826-831`). With tolerance `0` (default) commit is
   * immediate — behaviour unchanged from pre-PR3.
   */
  private startPointerDrag(e: PointerEvent, target: HTMLElement): void {
    // Clear any delay timer / pre-drag listener — we're past that window.
    this.cancelDragDelay()
    document.removeEventListener('pointermove', this.onPointerMoveBeforeDrag)

    if (this._fallbackTolerance <= 0) {
      this.commitPointerDrag(e, target)
      return
    }
    // Capture phase: pointer held, drag NOT yet committed. Listeners live on
    // `document`, so NO setPointerCapture here — Firefox freezes pointermove
    // coordinates at the pointerdown position while an element holds pointer
    // capture (observed with synthesized input; the tolerance distance then
    // never accrues and the drag never commits). Capture is taken at commit
    // time in commitPointerDrag, as it always was.
    this.pointerCaptureTarget = target
    this.activePointerId = e.pointerId
    this.dragStartPosition = { x: e.clientX, y: e.clientY }
    // SortableJS parity: `choose` (and chosenClass) fire at tap start,
    // BEFORE any movement. The rest of the drag (ghost, placeholder, start
    // event, global state) waits for the tolerance threshold.
    const idx = this.zone.getIndex(target)
    target.classList.add(this.ghostManager.getChosenClass())
    this.capturePhaseChose = true
    this.events.emit('choose', {
      item: target,
      items: [target],
      from: this.zone.element,
      to: this.zone.element,
      oldIndex: idx,
      newIndex: idx,
    })
    document.addEventListener('pointermove', this.onPointerMoveCapture)
    document.addEventListener('pointerup', this.onPointerUpCapture)
    document.addEventListener('pointercancel', this.onPointerUpCapture)
  }

  private onPointerMoveCapture = (e: PointerEvent): void => {
    const origin = this.dragStartPosition
    const target = this.pointerCaptureTarget
    if (!origin || !target || e.pointerId !== this.activePointerId) return
    // Chebyshev distance — matches legacy `Math.max(|dx|, |dy|) < tolerance`
    // at Sortable.js:827.
    if (
      Math.max(Math.abs(e.clientX - origin.x), Math.abs(e.clientY - origin.y)) <
      this._fallbackTolerance
    )
      return
    // Anchor the ghost's grab-point to the ORIGINAL pointerdown position —
    // the pointer has already traveled up to the tolerance (or the full
    // first automation step) by commit time.
    this.teardownCapturePhase()
    this.commitPointerDrag(e, target, origin)
    // The event that crossed the threshold is also the first real drag
    // move — process it, or a single-move drag (automation, fast flick)
    // commits at its final position without ever handling a move and the
    // drop becomes a no-op.
    this.onPointerMove(e)
  }

  // Pointer released (or cancelled) BEFORE the tolerance threshold — treat
  // as a click, not a drag. `choose` already fired at tap start (legacy
  // parity), so balance it with `unchoose`; no start/end, no DOM changes.
  private onPointerUpCapture = (e: PointerEvent): void => {
    if (e.pointerId !== this.activePointerId) return
    const target = this.pointerCaptureTarget
    if (target && this.capturePhaseChose) {
      target.classList.remove(this.ghostManager.getChosenClass())
      this.capturePhaseChose = false
      const idx = this.zone.getIndex(target)
      this.events.emit('unchoose', {
        item: target,
        items: [target],
        from: this.zone.element,
        to: this.zone.element,
        oldIndex: idx,
        newIndex: idx,
      })
    }
    this.teardownCapturePhase()
  }

  private teardownCapturePhase(): void {
    const t = this.pointerCaptureTarget
    if (t && this.activePointerId !== null) {
      try {
        t.releasePointerCapture(this.activePointerId)
      } catch {
        /* already released */
      }
    }
    document.removeEventListener('pointermove', this.onPointerMoveCapture)
    document.removeEventListener('pointerup', this.onPointerUpCapture)
    document.removeEventListener('pointercancel', this.onPointerUpCapture)
    this.pointerCaptureTarget = null
    this.activePointerId = null
    this.dragStartPosition = undefined
  }

  /**
   * Commit phase — the actual drag start. Creates the ghost, fires events,
   * registers with `globalDragState`. Reachable directly (tolerance 0) or
   * via {@link onPointerMoveCapture} after the tolerance threshold is met.
   */
  private commitPointerDrag(
    e: PointerEvent,
    target: HTMLElement,
    cursorOrigin?: { x: number; y: number }
  ): void {
    // Prevent text selection during drag (especially needed on iOS Safari)
    window.getSelection()?.removeAllRanges()
    this.savedBodyUserSelect = document.body.style.userSelect
    document.body.style.userSelect = 'none'
    document.body.style.setProperty('-webkit-user-select', 'none')

    // Multi-drag: dragging an already-selected item moves the whole
    // selection. Dragging an UNselected item moves just that item and does
    // NOT touch the selection — selecting is an explicit user gesture
    // (click / modifier+click), not a side effect of dragging.
    this.draggedItems = [target]
    if (this._selectionManager.isSelected(target)) {
      // Drag the selection in DOM order, not selection (click) order —
      // `getSelected()` returns the Set's insertion order, so a block
      // selected out of visual order (marquee, shift-range walked
      // backward, scattered ctrl-clicks) would otherwise land scrambled
      // at the drop site. Sort by index within the source zone so the
      // moved run preserves visual order (Sortable.js multiDrag parity).
      this.draggedItems = this._selectionManager
        .getSelected()
        .sort((a, b) => this.zone.getIndex(a) - this.zone.getIndex(b))
    }

    // Dim non-anchor selected items
    this.draggedItems.forEach((item) => {
      if (item !== target) {
        item.classList.add('sortable-multi-drag-source')
      }
    })

    // Capture the pointer to ensure we receive all subsequent events
    // Firefox throws an error for synthetic events, so we need to handle this gracefully
    try {
      target.setPointerCapture(e.pointerId)
    } catch (_err) {
      // This is expected for synthetic pointer events in Firefox - continue without capture
    }
    // `target` now holds pointer capture, which makes it the element the
    // browser draws the cursor from for the rest of the drag — see
    // syncDuplicate, which swaps in `copy` while duplicate mode is armed.
    this.dragElementPreviousCursor = target.style.cursor
    this.dragElement = target
    this.isPointerDragging = true
    this.activePointerId = e.pointerId
    this.startIndex = this.zone.getIndex(target)

    // Attach global pointer events
    document.addEventListener('pointermove', this.onPointerMove)
    document.addEventListener('pointerup', this.onPointerUp)
    document.addEventListener('pointercancel', this.onPointerCancel)
    // Capture phase, so the cancel wins over every other Escape handler.
    document.addEventListener('keydown', this.onEscapeDuringDrag, {
      capture: true,
    })
    // Re-resolve the drop target when the list autoscrolls under a held
    // pointer (#124). Capture phase — `scroll` doesn't bubble. Passive — the
    // handler only reads geometry, never calls `preventDefault`.
    document.addEventListener('scroll', this.onDocumentScrollDuringDrag, {
      capture: true,
      passive: true,
    })

    // Register with global drag state using pointer ID
    const dragId = `pointer-${this.activePointerId}`
    globalDragState.startDrag(
      dragId,
      this.draggedItems,
      this.zone.element,
      this,
      this.groupManager.getName(),
      this.draggedItems.map((item) => this.zone.getIndex(item)),
      this.events,
      this.controlled
    )

    const evt: SortableEvent = {
      item: target,
      items: this.draggedItems,
      from: this.zone.element,
      to: this.zone.element,
      oldIndex: this.startIndex,
      newIndex: this.startIndex,
    }
    // Emit choose first — unless the capture phase already did (legacy
    // parity: choose fires at tap start when fallbackTolerance > 0).
    if (this.capturePhaseChose) {
      this.capturePhaseChose = false
    } else {
      this.events.emit('choose', evt)
    }

    // Create ghost element for visual feedback. `fallbackClass` is applied
    // alongside `ghostClass` so fallback-mode styles can target a stable hook
    // (legacy parity for `forceFallback` UX). `fallbackOnBody` selects the
    // ghost's parent — `document.body` when true, the sortable zone's root
    // element when false (legacy default). `fallbackOffsetX` /
    // `fallbackOffsetY` shift the ghost relative to the cursor (additive,
    // matching legacy `fallbackOffset.x` / `.y`).
    const ghostOptions = {
      fallbackClass: this._fallbackClass,
      appendTo: this._fallbackOnBody ? document.body : this.zone.element,
      offsetX: this._fallbackOffsetX,
      offsetY: this._fallbackOffsetY,
      dataIdAttr: this._dataIdAttr,
      cursorOrigin,
    }
    if (this.draggedItems.length > 1) {
      this.ghostManager.createStackedGhost(
        target,
        this.draggedItems.length,
        e,
        ghostOptions
      )
    } else {
      this.ghostManager.createGhost(target, e, ghostOptions)
    }
    const placeholder = this.ghostManager.createPlaceholder(target, {
      dataIdAttr: this._dataIdAttr,
    })

    if (this.controlled) {
      // The placeholder takes the anchor's spot and the real items are
      // hidden in place (never structurally moved) — the ghost is the only
      // visual that follows the pointer. Sized before hiding.
      target.parentElement?.insertBefore(placeholder, target)
      this.hiddenDisplays = hideControlled(this.draggedItems)
    }

    // Live-track the configured duplicateKey for the rest of this drag —
    // pressed/released between pointer moves, not just held at start.
    if (this.duplicateKey) {
      document.addEventListener('keydown', this.onDuplicateKeyChange)
      document.addEventListener('keyup', this.onDuplicateKeyChange)
      // Seed from whatever's held right now (e.g. Alt already down at
      // pointerdown, or held through a fallbackTolerance capture phase).
      this.syncDuplicate(e)
    }

    // Then emit start event
    this.events.emit('start', evt)
  }

  private onPointerMove = (e: PointerEvent): void => {
    if (
      !this.isPointerDragging ||
      !this.dragElement ||
      e.pointerId !== this.activePointerId
    )
      return

    // Only process primary pointer events during drag
    if (!e.isPrimary) return

    // Remember the live pointer position so an autoscroll under a held
    // pointer can replay this resolution against the new scroll offset (#124).
    this.lastPointerMoveEvent = e

    e.preventDefault()

    // Update ghost position to follow cursor
    this.ghostManager.updateGhostPosition(e.clientX, e.clientY)

    const dragId = `pointer-${this.activePointerId}`
    const activeDrag = globalDragState.getActiveDrag(dragId)
    if (!activeDrag) return

    this.syncDuplicate(e)

    // Find the element under the mouse cursor. The cursor-following ghost
    // sits exactly there: its inline `pointer-events: none` normally keeps
    // it hit-transparent, but consumer CSS that re-enables pointer-events on
    // item DESCENDANTS (`.item .overlay { pointer-events: auto }`) defeats
    // the inherited none — elementFromPoint then returns the ghost's
    // interior and, since the ghost is an identity-stripped clone, every
    // index lookup on it misses. Hide the ghost for the hit test (legacy
    // parity: Sortable.js `_hideGhostForTarget`). Optional call: older
    // jsdom builds (CI) don't implement elementFromPoint.
    const ghostEl = this.ghostManager.getGhostElement()
    const savedGhostDisplay = ghostEl?.style.display
    if (ghostEl) ghostEl.style.display = 'none'
    const elementUnderMouse = document.elementFromPoint?.(e.clientX, e.clientY)
    if (ghostEl) ghostEl.style.display = savedGhostDisplay ?? ''
    const over = elementUnderMouse?.closest(
      this.draggable
    ) as HTMLElement | null

    // Resolve the target sortable container. When `over` is non-null this is
    // simply its parent. When it's null we may still be hovering over an
    // empty sortable container — walk up `elementUnderMouse` ancestors and
    // look for one registered with the drag-manager registry (#32). The
    // helper also widens its search to empty containers within their
    // `emptyInsertThreshold` of the cursor (#31).
    let targetZoneElement: HTMLElement | null
    if (over) {
      targetZoneElement = over.parentElement
    } else {
      targetZoneElement = this.findSortableContainerUnder(
        elementUnderMouse,
        e.clientX,
        e.clientY
      )
    }
    if (!targetZoneElement) return

    if (this.controlled) {
      const targetManager = this.findDragManagerForZone(targetZoneElement)
      if (targetManager) {
        // Same mid-drag event set as HTML5 (#121); pending updates live
        // because pointerup IS the commit.
        this.handleControlledMove(e, over, targetManager, activeDrag, {
          commitPending: true,
        })
      }
      return
    }

    // Find all Sortable instances and see which one manages this zone
    // We need to handle cross-zone movement by finding the right DragManager
    // For now, let's use a simpler approach and move the item to the hovered zone

    // Check if we can drop in this zone (group compatibility)
    // We need to find which drag manager handles this zone and check group compatibility
    // For now, we'll implement a simplified check by looking at the zone ID patterns

    // If hovering over a different zone, check if it's allowed
    if (this.dragElement.parentElement !== targetZoneElement) {
      // Simple group compatibility check based on the zone element and current group
      if (this.canDropInZone(targetZoneElement)) {
        const targetDragManager = this.findDragManagerForZone(targetZoneElement)
        const dragId = `pointer-${this.activePointerId}`

        // Register put target so GlobalDragState can determine clone vs move
        if (targetDragManager) {
          globalDragState.setPutTarget(
            dragId,
            targetZoneElement,
            targetDragManager,
            targetDragManager.groupManager.getName()
          )
        } else {
          globalDragState.setPutTarget(
            dragId,
            targetZoneElement,
            this,
            this.groupManager.getName()
          )
        }

        // Determine which element to insert: clone or original
        const currentActiveDrag = globalDragState.getActiveDrag(dragId)
        const itemsToInsert: HTMLElement[] =
          currentActiveDrag?.pullMode === 'clone' && currentActiveDrag.clones
            ? currentActiveDrag.clones
            : this.draggedItems

        // Gate the `onMove` dispatch on the same condition that triggers a
        // real insertion — at least one item is not already in the target.
        // Otherwise we'd re-fire `onMove` on every pointermove while the
        // pointer dwells in an already-entered target. See #60.
        const needsInsert = itemsToInsert.some(
          (el) => el.parentElement !== targetZoneElement
        )
        if (needsInsert) {
          const sourceParent = this.dragElement.parentElement
          if (!sourceParent) {
            // Architectural invariant violated — bail loudly. See #60.
            // eslint-disable-next-line no-console
            console.warn(
              '[resortable] cross-zone onMove skipped: source parent is null'
            )
            return
          }

          // Legacy parity (`Sortable.js:1789`): `related` falls back to the
          // target container when there is no sibling under the pointer.
          const related: HTMLElement = over ?? targetZoneElement
          const hasSibling = over !== null

          const targetZone = targetDragManager?.zone ?? this.zone
          const targetDraggables = targetZone.getItems()
          // No sibling under the pointer: append, unless a `hitArea` region
          // routed the drop here from before the zone's start edge (#126).
          const atStart =
            !hasSibling &&
            this.insertAtStartOfZone(e, targetZoneElement, targetDraggables)
          const newIndex = hasSibling
            ? targetDraggables.indexOf(over)
            : atStart
              ? 0
              : targetDraggables.length
          const oldIndex = Array.from(sourceParent.children).indexOf(
            this.dragElement
          )

          const draggedRect = this.dragElement.getBoundingClientRect()
          const targetRect = hasSibling
            ? over.getBoundingClientRect()
            : targetZoneElement.getBoundingClientRect()

          // Pointer cross-zone enter uses `insertBefore(item, over)`, so the
          // natural placement is BEFORE the related sibling when one exists;
          // legacy sets `willInsertAfter: false` for the container fallback.
          const willInsertAfter = false

          // Multi-item batching: dispatch ONCE; insert all or skip all (#60).
          const moveEvent: MoveEvent = {
            item: this.dragElement,
            items:
              this.draggedItems.length > 0
                ? this.draggedItems
                : [this.dragElement],
            from: sourceParent,
            to: targetZoneElement,
            oldIndex,
            newIndex,
            related,
            willInsertAfter,
            draggedRect,
            targetRect,
          }

          const moveResult = this.dispatchMove(moveEvent, e)
          if (moveResult === false) {
            // Cancelled — leave items in the source zone for this tick.
            return
          }

          // `-1` / `1` override: place items before / after the sibling when
          // one exists. With no sibling (related === container) the override
          // has no meaningful side, so we fall through to the natural
          // `insertBefore(item, null)` (≡ appendChild).
          let insertReference: Node | null =
            over ?? (atStart ? (targetDraggables[0] ?? null) : null)
          if (hasSibling && moveResult === 1) {
            insertReference = over.nextSibling
          } else if (hasSibling && moveResult === -1) {
            insertReference = over
          }

          itemsToInsert.forEach((el) => {
            if (el.parentElement !== targetZoneElement) {
              targetZoneElement.insertBefore(el, insertReference)
            }
          })
        }
      }
    } else {
      // Same zone movement — determine whether we're moving the clone or original
      const currentActiveDrag = globalDragState.getActiveDrag(dragId)
      const movingElement =
        currentActiveDrag?.pullMode === 'clone' &&
        currentActiveDrag.clones?.[0]?.parentElement === targetZoneElement
          ? currentActiveDrag.clones[0]
          : this.dragElement

      // Same-zone movement only meaningful when hovering over a draggable
      // sibling. With an empty container or padding hit, `over` is null —
      // there's no reorder to do, skip.
      if (over && over !== movingElement) {
        // Find the target DragManager's zone for proper index tracking
        const targetDragManager = this.findDragManagerForZone(targetZoneElement)
        const targetZone = targetDragManager?.zone ?? this.zone

        // Defer the move while FLIP animations are in progress — prevents
        // oscillation caused by elementFromPoint detecting elements at their
        // animated positions. Deferred, not dropped: see `settlingZone`.
        if (targetZone.isAnimating) {
          this.deferUntilSettled(targetZone, e)
          return
        }
        this.markResolved(e)

        // `sort: false` on the zone currently holding the item blocks further
        // repositioning inside it (#75). Use the MANAGER THAT OWNS
        // `targetZoneElement` — not always `this`, since the item may have
        // already moved into a different zone earlier in this same drag.
        if (!(targetDragManager ?? this).sort) return

        const currentItems = targetZone.getItems()
        const currentIndex = currentItems.indexOf(movingElement)
        const overIndex = currentItems.indexOf(over)

        if (
          currentIndex !== -1 &&
          overIndex !== -1 &&
          currentIndex !== overIndex
        ) {
          const naturalAfter = currentIndex < overIndex
          const draggedRect = movingElement.getBoundingClientRect()
          const targetRect = over.getBoundingClientRect()

          // Swap-threshold gate — `swapThreshold` / `invertSwap` used to be
          // ignored entirely on this path, so touch and fallback mode
          // reordered on any hover (#121).
          //
          // Measure the GHOST, not `movingElement`: nothing moves the real
          // item until a swap actually commits, so its rect stays parked in
          // its original slot for the whole hover. Adjacent items touch with
          // zero gap, so `movingElement` vs `over` overlaps by exactly 0 no
          // matter how far the cursor travels — any threshold > 0 would
          // freeze the drag outright, and `invertSwap` would fire
          // unconditionally. The cursor-following ghost is the moving visual,
          // which is why `handleControlledMove` measures it too.
          //
          // No ghost means nothing tracks the cursor, so there is no honest
          // rect to gate on: skip the gate rather than substitute
          // `movingElement`, whose rect is exactly the "no overlap" value
          // described above and would silently freeze the drag. Failing open
          // degrades to pre-#121 behavior (reorder on hover) instead.
          //
          // The threshold config is read from the manager owning the zone
          // being reordered — not always `this` — matching the `sort: false`
          // check above.
          const ghostForSwap = this.ghostManager.getGhostElement()
          if (
            ghostForSwap &&
            !(targetDragManager ?? this).shouldSwap(
              ghostForSwap.getBoundingClientRect(),
              targetRect,
              currentItems
            )
          ) {
            return
          }

          // Dispatch move BEFORE mutating the DOM so cancellation is a true
          // no-op for this tick (#33). Pointer pipeline uses the live
          // `PointerEvent` as `originalEvent`.
          const moveEvent: MoveEvent = {
            item: this.dragElement,
            items:
              this.draggedItems.length > 0
                ? this.draggedItems
                : [this.dragElement],
            from: targetZoneElement,
            to: targetZoneElement,
            oldIndex: currentIndex,
            newIndex: overIndex,
            related: over,
            willInsertAfter: naturalAfter,
            draggedRect,
            targetRect,
          }
          const moveResult = this.dispatchMove(moveEvent, e)
          if (moveResult === false) {
            // Cancelled — skip DOM move + downstream emissions for this tick.
            return
          }

          // Apply `-1` / `1` override by adjusting the target index relative
          // to the natural insertion point. See #33.
          let targetIndex = overIndex
          if (moveResult === 1 && !naturalAfter) targetIndex = overIndex + 1
          else if (moveResult === -1 && naturalAfter)
            targetIndex = overIndex - 1

          // An `onMove` override can collapse the target back onto the
          // current index, leaving nothing to do. `handleControlledMove`
          // guards the same case — without this, a no-op move would still
          // emit a full sort/update/change round.
          if (targetIndex === currentIndex) return

          // Use the DropZone's move method to get animations
          if (this.draggedItems.length > 1) {
            targetZone.moveMultiple(this.draggedItems, targetIndex)
          } else {
            targetZone.move(movingElement, targetIndex)
          }

          const isSourceList = activeDrag.fromZone === targetZoneElement

          // HTML5-pipeline parity (#121): `sort` fires on every reorder,
          // `update` + `change` only when reordering the list the drag
          // started in.
          //
          // `oldIndex` must index the list named by `from`/`to`. Once the
          // item has been dragged into another zone, `startIndex` is an index
          // into the ORIGINAL zone and is meaningless for a reorder happening
          // inside the destination — use the live index there. (Same-zone
          // keeps `startIndex`: the item never left, so it matches what the
          // HTML5 path reports.)
          const evt = {
            item: this.dragElement,
            items:
              this.draggedItems.length > 0
                ? this.draggedItems
                : [this.dragElement],
            from: targetZoneElement,
            to: targetZoneElement,
            oldIndex: isSourceList ? this.startIndex : currentIndex,
            newIndex: targetIndex,
          }

          // Each emit gets its own copy — the payload is handed to consumer
          // code, and a handler that mutates it must not corrupt the events
          // that follow. `sort` goes to the manager owning the reordered
          // zone (the HTML5 path gets that for free from its per-zone
          // `dragover` listener); `update`/`change` stay on the drag owner,
          // which is where they have always been emitted.
          ;(targetDragManager ?? this).events.emit('sort', { ...evt })
          if (isSourceList) {
            this.events.emit('update', { ...evt })
            this.events.emit('change', { ...evt })
          }
        }
      }
    }
  }

  // Autoscroll (AutoScrollPlugin) moves the list under the pointer on its own
  // rAF loop, firing no `pointermove`. Replay the last pointer position so the
  // drop target follows the scrolled content instead of freezing at the
  // pre-scroll row — otherwise a held-pointer edge drag drops at the source
  // index (#124). Capture phase so it catches scroll on any ancestor, since
  // `scroll` doesn't bubble.
  private onDocumentScrollDuringDrag = (): void => {
    this.scheduleReplay()
  }

  /** A pointer position that got past the animation gate. */
  private markResolved(e: Event): void {
    if (!this.isPointerDragging) return
    const { clientX: x, clientY: y } = e as MouseEvent
    this.resolvedPoint = { x, y }
  }

  /**
   * Pointer pipeline only: retry a gated move once `zone` settles. Skipped
   * when the pointer is still where the last resolved move put it — that
   * position already produced the swap now animating, and re-resolving it
   * against the settled layout can swap straight back (items of unequal
   * size), which is the oscillation the gate exists to prevent.
   */
  private deferUntilSettled(zone: DropZone, e: Event): void {
    if (!this.isPointerDragging) return
    const { clientX, clientY } = e as MouseEvent
    if (this.resolvedPoint?.x === clientX && this.resolvedPoint.y === clientY) {
      return
    }
    this.settlingZone = zone
    this.scheduleReplay()
  }

  /**
   * Replay `lastPointerMoveEvent` on the next animation frame (at most one
   * pending). A replay that hits a still-animating zone defers again, so this
   * polls once per frame until the animation ends.
   */
  private scheduleReplay(): void {
    if (!this.isPointerDragging || !this.lastPointerMoveEvent) return
    if (this.replayFrame !== null) return
    this.replayFrame = window.requestAnimationFrame(() => {
      this.replayFrame = null
      this.settlingZone = null
      if (!this.isPointerDragging || !this.lastPointerMoveEvent) return
      this.isReplaying = true
      try {
        this.onPointerMove(this.lastPointerMoveEvent)
      } finally {
        this.isReplaying = false
      }
    })
  }

  private onPointerUp = (e: PointerEvent): void => {
    if (!this.isPointerDragging || e.pointerId !== this.activePointerId) return

    // Drop-time truth: re-sync from the pointerup event itself (not just the
    // last-seen keydown/keyup) before cleanup reads `duplicate` off the
    // active drag.
    this.syncDuplicate(e)
    this.cleanupPointerDrag(false, true)
  }

  private onPointerCancel = (e: PointerEvent): void => {
    if (!this.isPointerDragging || e.pointerId !== this.activePointerId) return

    // Not a drop — an interrupted gesture. No duplicate is materialized (see
    // `isDrop` in cleanupPointerDrag); the DOM is left where the drag put it,
    // as it always has been on cancel.
    this.cleanupPointerDrag()
  }

  /**
   * Escape cancels the drag and puts everything back, as it already does for a
   * keyboard grab (`KeyboardManager.cancelGrab`) and as the browser does for a
   * native drag. Propagation stops here so one press does one thing: it must
   * not also clear the selection or close whatever hosts the list.
   */
  private onEscapeDuringDrag = (e: KeyboardEvent): void => {
    if (e.key !== 'Escape' || !this.isPointerDragging) return
    e.preventDefault()
    e.stopPropagation()

    // The button is still down, so the browser would keep routing the pointer
    // to an item that is no longer being dragged.
    const { dragElement, activePointerId } = this
    this.cleanupPointerDrag(true)
    try {
      if (activePointerId !== null) {
        dragElement?.releasePointerCapture(activePointerId)
      }
    } catch {
      /* never captured (synthetic event), or already released */
    }
  }

  private cleanupPointerDrag(revert = false, isDrop = false): void {
    // Undo the drag-time cursor before anything else can bail out early — a
    // stuck `cursor: copy` on the item would outlive the drag, and with the
    // gesture over there'd be nothing left to clear it.
    if (this.dragElement) {
      this.dragElement.style.cursor = this.dragElementPreviousCursor
      this.dragElementPreviousCursor = ''
    }
    // Same reasoning for a consumer's `setDragCursor`: it is scoped to one
    // gesture, and its document-wide rule would otherwise stick to the page.
    this.setDragCursor(null)

    // A pointerup/pointercancel can land in the same frame as the last
    // autoscroll scroll tick, before the deferred scroll-replay (#134) has
    // run — or while a move is still deferred behind a FLIP animation. Flush
    // it synchronously here, before any other teardown, while drag state is
    // still fully live — identical timing to the old synchronous replay. Otherwise the drop resolves against a placeholder
    // that's one scroll tick stale, resurrecting #124. Skipped on revert:
    // a cancelled drag doesn't need its last target re-resolved.
    if (!revert && this.replayFrame !== null && this.lastPointerMoveEvent) {
      window.cancelAnimationFrame(this.replayFrame)
      this.replayFrame = null
      // A move deferred by the animation gate: jump the zone's animations to
      // their end so the replay hit-tests the settled layout instead of
      // being gated (and dropped) one last time.
      this.settlingZone?.finishAnimations()
      this.settlingZone = null
      this.isReplaying = true
      try {
        this.onPointerMove(this.lastPointerMoveEvent)
      } finally {
        this.isReplaying = false
      }
    }

    // Did this drag ever actually move? `lastPointerMoveEvent` is set by
    // onPointerMove (past its guards) and nulled below, so null here means a
    // modifier+click with zero pointermove — which must NOT duplicate. A drag
    // that wandered off and came back still counts as moved.
    const moved = this.lastPointerMoveEvent !== null

    // Remove multi-drag-source class from all items
    this.draggedItems.forEach((item) => {
      item.classList.remove('sortable-multi-drag-source')
    })

    // Cancel any pending delay timer
    this.cancelDragDelay()
    document.removeEventListener('pointermove', this.onPointerMoveBeforeDrag)

    // Remove global pointer event listeners
    document.removeEventListener('pointermove', this.onPointerMove)
    document.removeEventListener('pointerup', this.onPointerUp)
    document.removeEventListener('pointercancel', this.onPointerCancel)
    document.removeEventListener('keydown', this.onEscapeDuringDrag, {
      capture: true,
    })
    document.removeEventListener('scroll', this.onDocumentScrollDuringDrag, {
      capture: true,
    })
    document.removeEventListener('keydown', this.onDuplicateKeyChange)
    document.removeEventListener('keyup', this.onDuplicateKeyChange)
    if (this.replayFrame !== null) {
      window.cancelAnimationFrame(this.replayFrame)
      this.replayFrame = null
    }
    this.settlingZone = null
    this.resolvedPoint = null
    this.lastPointerMoveEvent = null

    // Controlled mode: restore the consumer's DOM BEFORE endDrag emits the
    // intent events, so a synchronous state update in a handler re-renders
    // against clean DOM. Capture the placeholder rect first — the ghost
    // settles onto the drop position below.
    let controlledSettleRect: DOMRect | null = null
    if (this.controlled) {
      const placeholder = this.ghostManager.getPlaceholderElement()
      if (placeholder && !revert) {
        controlledSettleRect = placeholder.getBoundingClientRect()
      }
      this.ghostManager.destroyPlaceholder()
      if (this.hiddenDisplays) {
        restoreControlledHidden(this.hiddenDisplays)
        this.hiddenDisplays = null
      }
      if (revert && this.activePointerId !== null) {
        // Cancelled — end reports newIndex = oldIndex.
        globalDragState.clearPending(`pointer-${this.activePointerId}`)
      }
    }

    // If reverting (cancelled drag), put every dragged item back
    if (revert && this.activePointerId !== null) {
      const dragId = `pointer-${this.activePointerId}`
      const activeDrag = globalDragState.getActiveDrag(dragId)
      // Nothing landed anywhere: without this, `endDrag` would report a
      // cancelled cross-zone drag as a completed remove/add.
      globalDragState.clearPutTarget(dragId)
      if (activeDrag && !this.controlled) {
        activeDrag.clones?.forEach((clone) => clone.remove())
        activeDrag.clones = undefined
        this.returnItemsHome(activeDrag)
      }
    }

    // duplicateKey was armed at drop: leave a clone in the drop slot and
    // FLIP the original(s) back home. Must run BEFORE globalDragState.endDrag
    // (below) so its events read the settled DOM, and before the ghost-settle
    // block right after so the ghost lands on the copy, not the returned
    // original. Gated on `isDrop` — ONLY a real pointerup materializes.
    // Teardown paths (detach/destroy/`option()` rebuild), pointercancel and
    // the multi-touch abort all reach here too, and none of them may mutate
    // the DOM or fire a `clone` event. Skipped for controlled mode — no
    // consumer DOM to mutate; GlobalDragState.endControlledDrag reports the
    // same intent from `pending`/`duplicate` alone.
    const duplicateSettleRect =
      isDrop && moved && !this.controlled ? this.materializeDuplicate() : null

    // Animate ghost to final element position before destroying
    const ghost = this.ghostManager.getGhostElement()
    const dragEl = this.dragElement
    if (ghost && dragEl && !revert) {
      // Controlled mode: the item was restored to its original spot, so the
      // ghost settles onto where the placeholder sat (the drop position the
      // consumer is about to render) instead of the item's stale rect.
      // Duplicate: dragEl (the original) has already been moved back to its
      // start index by materializeDuplicate, so its own rect is now the
      // WRONG target — settle onto the clone's rect instead.
      const finalRect =
        controlledSettleRect ??
        duplicateSettleRect ??
        dragEl.getBoundingClientRect()
      const ghostRect = ghost.getBoundingClientRect()
      const deltaX = finalRect.left - ghostRect.left
      const deltaY = finalRect.top - ghostRect.top

      // Only animate if ghost is far enough from target
      if (Math.abs(deltaX) > 2 || Math.abs(deltaY) > 2) {
        ghost.style.transition = 'transform 150ms cubic-bezier(0.2, 0, 0, 1)'
        ghost.style.transform = `translate(${deltaX}px, ${deltaY}px)`

        // After animation, clean up. Guarded by identity: if a new drag has
        // started within the animation window, `getGhostElement()` will be
        // that new ghost, not `ghost` — so this no-ops instead of destroying
        // the wrong drag's ghost/placeholder (#131).
        const timer: { id?: number } = {}
        const cleanup = () => {
          window.clearTimeout(timer.id)
          // The SAME element re-grabbed within the animation window owns its
          // state classes again — whether the new drag has committed
          // (dragElement) or is still in the fallback-tolerance capture
          // phase (pointerCaptureTarget), which applies chosenClass at tap
          // start before dragElement is set. Its own cleanup removes them.
          const regrabbed =
            this.dragElement === dragEl || this.pointerCaptureTarget === dragEl
          if (this.ghostManager.getGhostElement() === ghost) {
            // Still this drop's ghost (a capture-phase re-grab creates no
            // new ghost, so it lands here too): settle is done, destroy it.
            // Passing dragEl also strips its state classes, so omit it on
            // a re-grab.
            this.ghostManager.destroy(regrabbed ? undefined : dragEl)
          } else if (!regrabbed) {
            // A newer drag owns the current ghost/placeholder — leave them
            // intact, but this drag's element still sheds its state classes
            // (nothing else removes them once this cleanup is skipped).
            dragEl.classList.remove(this.ghostManager.getChosenClass())
            dragEl.classList.remove(this.ghostManager.getDragClass())
          }
        }
        ghost.addEventListener('transitionend', cleanup, { once: true })
        // Fallback timeout in case transitionend doesn't fire
        timer.id = window.setTimeout(cleanup, 200)
      } else {
        this.ghostManager.destroy(dragEl)
      }
    } else if (dragEl) {
      this.ghostManager.destroy(dragEl)
    }

    // Global drag state handles the end event and cleanup
    if (this.activePointerId !== null) {
      const dragId = `pointer-${this.activePointerId}`
      globalDragState.endDrag(dragId)
    }
    // Restore text selection ability
    document.body.style.userSelect = this.savedBodyUserSelect
    document.body.style.setProperty(
      '-webkit-user-select',
      this.savedBodyUserSelect || ''
    )
    this.savedBodyUserSelect = ''

    this.startIndex = -1
    this.isPointerDragging = false
    this.activePointerId = null
    this.dragElement = null
    this.draggedItems = []
  }

  // Bound once so add/removeEventListener target the same reference.
  private onDuplicateKeyChange = (e: KeyboardEvent): void => {
    this.syncDuplicate(e)
  }

  /**
   * Live-evaluate the configured `duplicateKey` against `e` and push the
   * result into `globalDragState`, so whichever event happens to be current
   * at drop time (pointerup) is what decides duplicate vs move. No-op when
   * the feature is off or no pointer drag is active.
   */
  /**
   * Set the cursor shown for the rest of the current drag, or clear it with
   * `null`.
   *
   * Exists because a consumer cannot reach the cursor themselves. On the
   * pointer pipeline the browser draws the cursor from the pointer-capture
   * target — the dragged item — so styling the ghost, the placeholder, or
   * whatever sits under the pointer has no effect; and in controlled mode
   * that capture target is hidden with `display: none`, which has no layout
   * box and paints no cursor at all. Any inline cursor a consumer wrote there
   * would also be overwritten on the next pointermove by `syncDuplicate`.
   *
   * So the pointer pipeline gets a document-wide `!important` rule instead,
   * which is immune to all three problems.
   *
   * The native pipeline cannot use CSS at all: during a native drag session
   * the browser owns the cursor and reads it from `dropEffect`. The override
   * is mapped onto that, which supports only four outcomes — `copy`, `move`,
   * `link` (also `alias`), and `none` (also `no-drop` / `not-allowed`). Any
   * other value is ignored there.
   *
   * @param cursor - A CSS cursor keyword, or null to restore the default.
   */
  public setDragCursor(cursor: string | null): void {
    dragCursorOverride = cursor
    const existing = document.getElementById(
      DRAG_CURSOR_STYLE_ID
    ) as HTMLStyleElement | null
    if (!cursor) {
      existing?.remove()
      return
    }
    const style = existing ?? document.createElement('style')
    style.id = DRAG_CURSOR_STYLE_ID
    style.textContent = `*{cursor:${cursor}!important}`
    if (!existing) document.head.appendChild(style)
  }

  /**
   * The `globalDragState` key for whichever pipeline is currently dragging,
   * or null when nothing is. Shared machinery (`duplicateKey`) runs on both,
   * and only the key differs.
   */
  private currentDragId(): string | null {
    // The live pointer drag wins. Both flags can be set at once — touch falls
    // through to the pointer pipeline even under `nativeDrag` — and answering
    // `'html5-drag'` there would point `syncDuplicate` and
    // `materializeDuplicate` at a different drag entirely, cloning and
    // reinserting its items mid-gesture.
    if (this.isPointerDragging && this.activePointerId !== null) {
      return `pointer-${this.activePointerId}`
    }
    if (this.isNativeDragging) return 'html5-drag'
    if (this.activePointerId !== null) return `pointer-${this.activePointerId}`
    return null
  }

  private syncDuplicate(e: PointerEvent | KeyboardEvent | DragEvent): void {
    const dragId = this.currentDragId()
    if (!this.duplicateKey || dragId === null) return
    // A scroll-replay re-runs onPointerMove with a stale event whose
    // modifier flags predate any keydown/keyup handled since — never let it
    // overwrite the live duplicate state.
    if (this.isReplaying) return
    const active = isModifierHeld(e, this.duplicateKey)
    globalDragState.setDuplicate(dragId, active)
    this.ghostManager
      .getGhostElement()
      ?.classList.toggle(DUPLICATE_CLASS, active)
    this.ghostManager
      .getPlaceholderElement()
      ?.classList.toggle(DUPLICATE_CLASS, active)
    // Preview what the drop will actually do. A move takes the item out of
    // its home slot, so controlled mode hides it there and the placeholder
    // shows where it lands. A duplicate LEAVES the original in place, so
    // while the modifier is armed the original is un-hidden and the
    // placeholder previews the incoming copy instead — the preview now
    // matches the post-drop state in both modes, and flips live as the
    // modifier is pressed and released.
    //
    // ponytail: the un-hide/re-hide is a raw style write, so the list
    // reflows by one item-height without a FLIP animation. Route through
    // AnimationManager.animateReorder if that reads as a jump in practice.
    if (this.controlled && this.hiddenDisplays) {
      setControlledHidden(this.hiddenDisplays, !active)
    }
    // Cursor feedback, on the dragged item because it holds pointer capture
    // and the browser draws the cursor from the capture target — styling
    // anything else (ghost, placeholder, the element under the pointer) is
    // simply not visible mid-drag.
    //
    // This works precisely BECAUSE of the un-hide above: a capture target
    // with `display: none` has no layout box and paints no cursor at all, so
    // in controlled mode the copy cursor only becomes drawable once the
    // original is visible again. The two halves of duplicate feedback are the
    // same mechanism. (Uncontrolled drags never hide the item, so the cursor
    // works there without the un-hide.)
    //
    // Inline rather than a class so `duplicateKey` signals itself with no
    // stylesheet required from the consumer; restored in cleanupPointerDrag.
    // Guarded on change because syncDuplicate runs on every pointermove.
    // A consumer's `setDragCursor` override outranks the duplicate cursor —
    // without this, the write below would undo it on the very next
    // pointermove, which is the trap that made an app-side cursor impossible.
    if (this.dragElement && dragCursorOverride === null) {
      const next = active ? 'copy' : this.dragElementPreviousCursor
      if (this.dragElement.style.cursor !== next) {
        this.dragElement.style.cursor = next
      }
    }
  }

  /**
   * `duplicateKey` was held at drop: leave a clone in the drop slot and
   * FLIP the original(s) back to their start index in the source zone.
   * Called from `cleanupPointerDrag`, after any revert and BEFORE
   * `globalDragState.endDrag` — see the call site for why the ordering is
   * load-bearing. Returns the anchor item's clone rect for the ghost-settle
   * step (or null when nothing was materialized), since the original no
   * longer sits at the drop position once this returns.
   */
  private materializeDuplicate(anchor?: HTMLElement): DOMRect | null {
    const dragId = this.currentDragId()
    if (dragId === null) return null
    const activeDrag = globalDragState.getActiveDrag(dragId)
    // Anti-double-clone: a cross-zone group `pull: 'clone'` drag already
    // created `clones` in `setPutTarget` — don't clone again here.
    if (!activeDrag?.duplicate || activeDrag.clones) return null

    // An item orphaned mid-drag (external re-render, zone teardown) has no
    // slot to clone into. Bail before touching anything: a partial
    // materialization would hand `applyDuplicate` a detached clone and the
    // `clone` event would report newIndex -1, which consumers splice on.
    // The drop degrades to a plain move.
    if (activeDrag.items.some((item) => !item.parentElement)) {
      // eslint-disable-next-line no-console
      console.warn(
        '[resortable] materializeDuplicate: item has no parent, aborting duplicate'
      )
      return null
    }

    // The copy takes the drop slot wherever the original currently sits —
    // works for both same-zone and cross-zone drops without extra branching.
    const clones = activeDrag.items.map((item) => {
      const clone = createDragClone(item)
      item.parentElement?.insertBefore(clone, item)
      return clone
    })

    this.returnItemsHome(activeDrag)

    globalDragState.applyDuplicate(dragId, clones)

    // `dragElement` is the pointer pipeline's anchor and is null on the
    // native one, which passes its anchor in instead.
    const anchorIndex = activeDrag.items.indexOf(
      anchor ?? (this.dragElement as HTMLElement)
    )
    const anchorClone = clones[anchorIndex] ?? clones[0]
    return anchorClone?.getBoundingClientRect() ?? null
  }

  /**
   * Re-insert the dragged items into the source zone at their start indices,
   * ascending, FLIP-animating the return. `this.zone` is this manager's own
   * zone, which is always the drag's `fromZone` here: cleanup only ever runs
   * on the manager that started the drag (it owns the document pointer
   * listeners), regardless of which zone the items are in now.
   */
  private returnItemsHome(activeDrag: ActiveDrag): void {
    // An item with no parent was removed by the consumer mid-drag; bringing it
    // back would resurrect it.
    const order = activeDrag.items
      .map((item, i) => ({ item, index: activeDrag.startIndices[i] }))
      .filter(({ item }) => item.parentElement)
      .sort((a, b) => a.index - b.index)
    if (order.every(({ item, index }) => this.zone.getIndex(item) === index)) {
      return
    }
    order.forEach(({ item }) => item.remove())
    for (const { item, index } of order) {
      const rest = this.zone.getItems()
      // Past the last item, stay ahead of any non-sortable trailing children.
      const ref = rest[index] ?? rest[rest.length - 1]?.nextSibling ?? null
      this.zone.insertWithAnimation(item, ref)
    }
  }

  /** Find the DragManager instance that manages a specific zone */
  private findDragManagerForZone(targetZone: HTMLElement): DragManager | null {
    return dragManagerRegistry.get(targetZone) || null
  }

  /**
   * Resolve the sortable container the pointer is currently targeting.
   *
   * 1. Walk up `el`'s ancestor chain looking for a registered sortable
   *    container (#32 — covers both populated containers and empties the
   *    cursor is directly inside). When the nearest such container can't
   *    accept THIS drag (group mismatch) but the hovered item nests a
   *    container that CAN — the nested-sortables case, e.g. a clip dropped
   *    on a song's header while the song's clip grid lives just below —
   *    prefer that compatible nested container (#124).
   * 2. If no ancestor matches and cursor coordinates were supplied, scan
   *    registered *empty* sortables and pick the first one whose bounding
   *    rect — expanded by its `emptyInsertThreshold` — contains the
   *    cursor (#31 — covers \"close enough to count\" UX).
   */
  private findSortableContainerUnder(
    el: Element | null,
    x?: number,
    y?: number
  ): HTMLElement | null {
    let cur: Element | null = el
    while (cur) {
      if (cur instanceof HTMLElement && dragManagerRegistry.has(cur)) {
        // A registered container the drag can't join (e.g. a clip over the
        // outer song-list zone) may still enclose the pointer inside an
        // item whose own subtree holds a group-compatible container — the
        // song's clip grid. Resolve to that so a drop onto any part of the
        // target item (header, padding) lands in its nested list (#124).
        if (this.activePointerId !== null && !this.canDropInZone(cur)) {
          const nested = this.findCompatibleNestedZone(cur, el, y)
          if (nested) return nested
        }
        return cur
      }
      cur = cur.parentElement
    }

    if (x === undefined || y === undefined) return null

    for (const [zoneEl, manager] of dragManagerRegistry) {
      // Only widen for empty containers — non-empty ones would have been
      // caught by the elementFromPoint ancestor walk above.
      if (zoneEl.querySelector(manager.draggable)) continue
      const threshold = manager._emptyInsertThreshold
      if (!threshold) continue
      const rect = zoneEl.getBoundingClientRect()
      if (
        x >= rect.left - threshold &&
        x <= rect.right + threshold &&
        y >= rect.top - threshold &&
        y <= rect.bottom + threshold
      ) {
        return zoneEl
      }
    }

    // Third pass, lowest priority (#126): a zone can opt into claiming drops
    // that land anywhere inside a surrounding `hitArea` region but over no
    // zone/item directly. Each zone's `closest(hitArea)` is its own region
    // (e.g. the song row around a clip list), so a DOM `contains` test picks
    // the right zone even with many rows. Skip regions whose group won't
    // accept this drag so an incompatible region can't shadow a compatible
    // one; final acceptance is still enforced in `handleControlledMove`.
    for (const [zoneEl, manager] of dragManagerRegistry) {
      if (!manager._hitArea) continue
      if (this.activePointerId !== null && !this.canDropInZone(zoneEl)) continue
      try {
        const region = zoneEl.closest(manager._hitArea)
        if (region && el && region.contains(el)) return zoneEl
      } catch {
        // Invalid `hitArea` selector — fail closed (skip this zone) so a
        // malformed selector can't abort drop-target resolution mid-drag.
      }
    }
    return null
  }

  /**
   * Nested-sortables fallback for {@link findSortableContainerUnder}: the
   * ancestor walk landed on `outerZone`, a registered container this drag
   * can't join. Find the item of `outerZone` the pointer is inside, then a
   * group-compatible registered container nested in that item (a song's
   * clip grid under its header). Returns the nested container nearest the
   * pointer's `y`, or null when the item nests no compatible container.
   */
  private findCompatibleNestedZone(
    outerZone: HTMLElement,
    pointerEl: Element | null,
    y?: number
  ): HTMLElement | null {
    // Direct child of `outerZone` that contains the pointer — the hovered
    // item (e.g. the `.song`). Bail if the pointer isn't inside an item.
    let item: Element | null = pointerEl
    while (item && item.parentElement !== outerZone) {
      item = item.parentElement
    }
    if (!item) return null

    let best: HTMLElement | null = null
    let bestDist = Infinity
    for (const [zoneEl] of dragManagerRegistry) {
      if (zoneEl === outerZone || !item.contains(zoneEl)) continue
      if (!this.canDropInZone(zoneEl)) continue
      if (y === undefined) return zoneEl
      const rect = zoneEl.getBoundingClientRect()
      // Distance from the pointer to the zone's vertical span (0 inside).
      const dist =
        y < rect.top ? rect.top - y : y > rect.bottom ? y - rect.bottom : 0
      if (dist < bestDist) {
        bestDist = dist
        best = zoneEl
      }
    }
    return best
  }

  /** Get the selection manager for this drag manager */
  public getSelectionManager(): SelectionManager {
    return this._selectionManager
  }

  /** Get the keyboard manager for this drag manager */
  public getKeyboardManager(): KeyboardManager {
    return this.keyboardManager
  }

  /** Get the group manager for this drag manager */
  public getGroupManager(): GroupManager {
    return this.groupManager
  }

  /** Check if currently dragging */
  public get isDragging(): boolean {
    return this.isPointerDragging
  }

  /** Get the selection manager interface for plugins */
  public get selectionManager(): SelectionManagerInterface {
    return this._selectionManager
  }

  /** Check if we can drop in a target zone based on group compatibility */
  private canDropInZone(targetZone: HTMLElement): boolean {
    const targetDragManager = this.findDragManagerForZone(targetZone)
    if (!targetDragManager) {
      // If no drag manager found, fall back to heuristic
      return this.canDropInZoneHeuristic(targetZone)
    }

    // Use proper group compatibility check
    if (this.activePointerId !== null) {
      const dragId = `pointer-${this.activePointerId}`
      return globalDragState.canAcceptDrop(
        dragId,
        targetDragManager.groupManager.getName()
      )
    }
    return false
  }

  /** Fallback heuristic for group compatibility when no DragManager is found */
  private canDropInZoneHeuristic(_targetZone: HTMLElement): boolean {
    // Without a registered DragManager for the target zone, we cannot
    // determine group compatibility. Return false to be safe.
    return false
  }

  /**
   * Check if the pointer/drag target falls under the `ignore` selector
   * (descendants of draggable items that should NOT initiate a drag —
   * legacy default `'a, img'`).
   *
   * Target-only match (no ancestor walk) — matches legacy
   * `Sortable.js:620` semantics where each comma-separated criterion is
   * trimmed and tested individually. We split on `,` rather than passing
   * the whole selector to `Element.matches()` so a malformed criterion
   * cannot throw a `SyntaxError` and abort all subsequent checks.
   *
   * @param target - The original event target (typically `event.target`).
   * @returns `true` if the target matches any criterion in `ignore`.
   */
  private shouldIgnoreTarget(target: EventTarget | null): boolean {
    if (!this.ignore || !(target instanceof Element)) {
      return false
    }
    const criteria = this.ignore.split(',')
    for (const criterion of criteria) {
      const selector = criterion.trim()
      if (!selector) continue
      try {
        if (target.matches(selector)) {
          return true
        }
      } catch {
        // Invalid selector — skip silently so a single bad criterion
        // does not break ignore-matching for the rest.
      }
    }
    return false
  }

  /**
   * Check if drag should be allowed based on handle and filter options
   * @param event - The triggering event (drag or pointer)
   * @param dragTarget - The element that would be dragged
   * @returns true if drag should be allowed, false otherwise
   */
  private shouldAllowDrag(event: Event, dragTarget: HTMLElement): boolean {
    const eventTarget = targetElement(event)
    if (!eventTarget) return false

    // Check ignore option — if the event target matches any selector in
    // `ignore`, abort drag-initiation so the browser's native handling of
    // links/images/etc. proceeds. Legacy parity: target-only match, no
    // `preventDefault` (so `<a>` navigation and `<img>` native drag still
    // work). See legacy-sortable/src/Sortable.js:620 and issue #30.
    if (this.shouldIgnoreTarget(eventTarget)) {
      return false
    }

    // Check filter option - if event target matches filter, prevent drag
    if (this.filter && eventTarget.matches(this.filter)) {
      // Prevent default if configured
      if (this.preventOnFilter) {
        event.preventDefault()
      }
      // Call onFilter callback if provided
      if (this.onFilter) {
        this.onFilter(event)
      }
      return false
    }

    // Check handle option - if handle is specified, drag must start from handle
    if (this.handle) {
      // Check if the event target or any of its parents within dragTarget matches the handle selector
      let currentElement: HTMLElement | null = eventTarget
      let foundHandle = false

      // Traverse up the DOM tree looking for handle, but stay within dragTarget
      while (currentElement && dragTarget.contains(currentElement)) {
        if (currentElement.matches(this.handle)) {
          foundHandle = true
          break
        }
        currentElement = currentElement.parentElement
      }

      // If handle is specified but not found, prevent drag
      if (!foundHandle) {
        return false
      }
    }

    return true
  }

  /**
   * Update which items are draggable based on the draggable selector
   */
  private updateDraggableItems(): void {
    // Update draggable attribute based on selector
    const draggableItems = this.zone.element.querySelectorAll(this.draggable)
    for (const item of draggableItems) {
      if (
        item instanceof HTMLElement &&
        item.parentElement === this.zone.element
      ) {
        // Don't set draggable=true on touch devices — it triggers HTML5 DnD
        // which has zero mobile browser support and interferes with pointer
        // events. `nativeDrag` opts back in: without `draggable` there is no
        // `dragstart` at all, so a touchscreen laptop would lose the native
        // path for its mouse. Touch gestures are still routed to the pointer
        // pipeline, by the yield in `onPointerDown` and the touch-initiated
        // bail in `onDragStart`.
        const isTouchDevice = navigator.maxTouchPoints > 0
        item.draggable = this._nativeDrag || !isTouchDevice

        // Set touch-action on draggable items / handles.
        // When a touch delay is configured, use 'manipulation' (allows scroll/tap
        // but disables double-tap-zoom) so the page remains scrollable while the
        // hold timer decides whether a drag is intended. Without a delay, use 'none'
        // so the browser doesn't intercept the touch for scrolling.
        const hasTouchDelay = this.delayOnTouchOnly > 0
        const touchActionValue = hasTouchDelay ? 'manipulation' : 'none'

        if (this.handle) {
          const handles = item.querySelectorAll(this.handle)
          handles.forEach((handle) => {
            if (handle instanceof HTMLElement) {
              this.originalTouchActions.set(handle, handle.style.touchAction)
              handle.style.touchAction = touchActionValue
            }
          })
        } else {
          this.originalTouchActions.set(item, item.style.touchAction)
          item.style.touchAction = touchActionValue
        }
      }
    }

    // Set draggable=false for items that don't match the selector
    for (const child of this.zone.getItems()) {
      if (!child.matches(this.draggable)) {
        child.draggable = false
      }
    }
  }

  /**
   * Check if an element is draggable based on the draggable selector
   */
  private isDraggable(element: HTMLElement): boolean {
    return element.matches(this.draggable)
  }

  /**
   * Handle delayed drag start for touch/mouse with delay option
   */
  private startDragDelay(
    event: PointerEvent,
    target: HTMLElement,
    callback: () => void
  ): void {
    // Determine if delay should be applied
    const isTouch = event.pointerType === 'touch'
    const effectiveDelay = isTouch ? this.delayOnTouchOnly : this.delay

    if (effectiveDelay <= 0) {
      callback()
      return
    }

    // Store initial position for threshold checking
    this.dragStartPosition = { x: event.clientX, y: event.clientY }

    // Apply hold feedback for touch
    if (isTouch) {
      this.holdTarget = target
      this.holdOriginalStyles = {
        transform: target.style.transform,
        boxShadow: target.style.boxShadow,
        transition: target.style.transition,
      }
      target.classList.add('sortable-holding')
      target.style.transition = 'transform 150ms ease, box-shadow 150ms ease'
      target.style.transform = 'scale(1.03)'
      target.style.boxShadow = '0 8px 24px rgba(0,0,0,0.15)'
    }

    // Set up delay timer
    this.dragStartTimer = window.setTimeout(() => {
      this.dragStartTimer = undefined
      this.dragStartPosition = undefined
      this.clearHoldFeedback()
      callback()
    }, effectiveDelay)

    // Add temporary move handler to check threshold
    const onMove = (e: PointerEvent): void => {
      if (!this.dragStartPosition || !this.dragStartTimer) {
        document.removeEventListener('pointermove', onMove)
        return
      }

      const dx = Math.abs(e.clientX - this.dragStartPosition.x)
      const dy = Math.abs(e.clientY - this.dragStartPosition.y)
      const distance = Math.sqrt(dx * dx + dy * dy)

      // Cancel drag if movement exceeds threshold
      if (distance > this.touchStartThreshold) {
        this.cancelDragDelay()
        document.removeEventListener('pointermove', onMove)
      }
    }

    const onUp = (): void => {
      this.cancelDragDelay()
      document.removeEventListener('pointermove', onMove)
      document.removeEventListener('pointerup', onUp)
      document.removeEventListener('pointercancel', onUp)
    }

    document.addEventListener('pointermove', onMove)
    document.addEventListener('pointerup', onUp)
    document.addEventListener('pointercancel', onUp)
  }

  /**
   * Cancel delayed drag start
   */
  private cancelDragDelay(): void {
    if (this.dragStartTimer) {
      window.clearTimeout(this.dragStartTimer)
      this.dragStartTimer = undefined
    }
    this.dragStartPosition = undefined
    this.clearHoldFeedback()
  }

  /**
   * Clear hold-to-drag visual feedback
   */
  private clearHoldFeedback(): void {
    if (this.holdTarget && this.holdOriginalStyles) {
      this.holdTarget.classList.remove('sortable-holding')
      this.holdTarget.style.transform = this.holdOriginalStyles.transform
      this.holdTarget.style.boxShadow = this.holdOriginalStyles.boxShadow
      this.holdTarget.style.transition = this.holdOriginalStyles.transition
    }
    this.holdTarget = null
    this.holdOriginalStyles = null
  }
}
