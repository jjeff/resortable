import { SelectionManager } from './SelectionManager.js'
import { DropZone } from './DropZone.js'
import { SortableEventSystem } from './EventSystem.js'
import { globalDragState } from './GlobalDragState.js'
import { GhostManager } from './GhostManager.js'
import {
  hideControlled,
  restoreControlledHidden,
  isModifierHeld,
} from '../utils/dom.js'

/**
 * Handles keyboard navigation and operations for sortable lists
 * @internal
 */
export class KeyboardManager {
  private isGrabbing = false
  private grabbedItems: HTMLElement[] = []
  private originalIndices: number[] = []
  private announcer: HTMLElement | null = null
  private announceTimer: number | null = null

  private deselectOnClickOutside: boolean
  private multiDrag: boolean
  // When set, click-to-select requires this modifier key; plain clicks pass
  // through to the app untouched (see the `multiDragKey` option).
  private multiDragKey: 'ctrl' | 'meta' | 'shift' | 'alt' | null
  // With a drag `handle` configured, modifier-click selection follows it:
  // clicks elsewhere in the item (e.g. inside a nested sortable) pass
  // through. Matches drag semantics — the handle is the item's grab surface.
  private handle: string | null
  private dataIdAttr: string
  private onDocumentClick: ((e: MouseEvent) => void) | null = null
  // Recomputes item ARIA/tabindex whenever the container's children change —
  // a framework (React) adding, removing or reordering items, or a drop
  // moving them. Without it `aria-posinset`/`aria-setsize` went stale after
  // any change this manager didn't make itself.
  private itemObserver: MutationObserver | null = null

  // Controlled mode (see the `controlled` option): grabbed items are hidden
  // in place and the placeholder is what arrow keys move; endDrag emits the
  // intent from pending state.
  private controlled: boolean
  private ghostManager?: GhostManager
  private hiddenDisplays: Map<HTMLElement, string> | null = null
  private draggableSelector: string
  // `sort: false` blocks keyboard reordering within this list. Keyboard moves
  // never leave the list, so arrow keys do nothing while grabbed. Updated by
  // `DragManager.setSort`.
  public sort: boolean

  constructor(
    private container: HTMLElement,
    private zone: DropZone,
    private selectionManager: SelectionManager,
    private events: SortableEventSystem,
    private groupName: string,
    options?: {
      deselectOnClickOutside?: boolean
      multiDrag?: boolean
      multiDragKey?: 'ctrl' | 'meta' | 'shift' | 'alt' | null
      handle?: string
      controlled?: boolean
      ghostManager?: GhostManager
      draggable?: string
      dataIdAttr?: string
      sort?: boolean
    }
  ) {
    this.deselectOnClickOutside = options?.deselectOnClickOutside ?? true
    this.multiDrag = options?.multiDrag ?? false
    this.multiDragKey = options?.multiDragKey ?? null
    this.handle = options?.handle ?? null
    this.controlled = options?.controlled ?? false
    this.ghostManager = options?.ghostManager
    this.draggableSelector = options?.draggable ?? '.sortable-item'
    this.dataIdAttr = options?.dataIdAttr ?? 'data-id'
    this.sort = options?.sort ?? true
    this.setupAnnouncer()
  }

  /**
   * Attach keyboard event listeners
   */
  public attach(): void {
    this.container.addEventListener('keydown', this.onKeyDown)
    this.container.addEventListener('click', this.onClick)
    this.container.addEventListener('focus', this.onFocus, true) // Use capture to handle focus on children

    // Make container focusable if it isn't already
    if (!this.container.hasAttribute('tabindex')) {
      this.container.setAttribute('tabindex', '-1')
    }

    // Add ARIA attributes
    this.container.setAttribute('role', 'listbox')
    this.container.setAttribute('aria-multiselectable', 'true')
    this.container.setAttribute(
      'aria-label',
      'Sortable list. Use arrow keys to navigate, space to select, and enter to move items.'
    )

    // Mark sortable items, and keep them marked as the list changes.
    // `childList` only: attribute writes don't retrigger it, and nested
    // lists are their own manager's concern.
    this.updateItemAttributes()
    this.itemObserver?.disconnect()
    this.itemObserver = new MutationObserver(() => this.updateItemAttributes())
    this.itemObserver.observe(this.container, { childList: true })

    // Click outside to deselect (yielded to MarqueeSelectPlugin when active)
    if (this.deselectOnClickOutside) {
      this.onDocumentClick = (e: MouseEvent) => {
        // If MarqueeSelectPlugin is handling click-away, yield to it
        if (this.container.dataset?.marqueeClickAway === 'true') return
        if (!this.container.contains(e.target as Node)) {
          this.selectionManager.clearSelection()
        }
      }
      document.addEventListener('click', this.onDocumentClick)
    }
  }

  /**
   * Detach keyboard event listeners
   */
  public detach(): void {
    this.container.removeEventListener('keydown', this.onKeyDown)
    this.container.removeEventListener('click', this.onClick)
    this.container.removeEventListener('focus', this.onFocus, true)
    this.itemObserver?.disconnect()
    this.itemObserver = null

    if (this.onDocumentClick) {
      document.removeEventListener('click', this.onDocumentClick)
      this.onDocumentClick = null
    }

    // Clean up ARIA attributes
    this.container.removeAttribute('role')
    this.container.removeAttribute('aria-label')

    // Reset tabindex on items
    const items = this.zone.getItems()
    items.forEach((item) => {
      item.setAttribute('tabindex', '-1')
    })

    // Clean up announcer only if no other instances are using it
    if (this.announcer) {
      // Check if any other sortable instances exist
      const sortableElements = document.querySelectorAll('[role="listbox"]')
      if (sortableElements.length <= 1) {
        // We're the last one, remove the announcer
        this.announcer.remove()
      }
      this.announcer = null
    }
  }

  /**
   * Handle keydown events
   */
  private onKeyDown = (e: KeyboardEvent): void => {
    const target = e.target as HTMLElement

    // Never hijack keys while the user is typing. A text field or
    // contentEditable region (e.g. an inline-editable item title) can live
    // INSIDE a sortable item; without this guard, Space/arrows/Escape were
    // treated as keyboard-DnD commands and never reached the field.
    if (target.isContentEditable || target.matches('input, textarea, select')) {
      return
    }

    // Handle events on sortable items or the container
    // When using container.press() in tests, the target is the container
    // When pressing keys normally, the target is the focused element
    if (
      !target.matches(this.draggableSelector) &&
      target !== this.container &&
      !this.container.contains(target)
    ) {
      return
    }

    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault()
        if (this.isGrabbing) {
          this.moveGrabbedDown()
        } else if (e.shiftKey) {
          // Extend selection with Shift+ArrowDown
          const focused = this.selectionManager.getFocused()
          if (focused) {
            const items = this.zone.getItems()
            const currentIndex = items.indexOf(focused)
            if (currentIndex < items.length - 1) {
              const nextItem = items[currentIndex + 1]
              this.selectionManager.setFocus(nextItem)
              this.selectionManager.select(nextItem, true) // true to add to selection
            }
          }
        } else {
          this.selectionManager.focusNext()
        }
        break

      case 'ArrowUp':
        e.preventDefault()
        if (this.isGrabbing) {
          this.moveGrabbedUp()
        } else if (e.shiftKey) {
          // Extend selection with Shift+ArrowUp
          const focused = this.selectionManager.getFocused()
          if (focused) {
            const items = this.zone.getItems()
            const currentIndex = items.indexOf(focused)
            if (currentIndex > 0) {
              const prevItem = items[currentIndex - 1]
              this.selectionManager.setFocus(prevItem)
              this.selectionManager.select(prevItem, true) // true to add to selection
            }
          }
        } else {
          this.selectionManager.focusPrevious()
        }
        break

      case ' ': // Space
        e.preventDefault()
        if (!this.isGrabbing) {
          const focused = this.selectionManager.getFocused()
          if (focused) {
            if (e.shiftKey && this.selectionManager.getLastSelected()) {
              // Range selection with Shift+Space
              const lastSelected = this.selectionManager.getLastSelected()
              if (lastSelected) {
                this.selectionManager.selectRange(lastSelected, focused)
              }
            } else {
              // Toggle selection. In multi-select mode (multiDrag), the
              // toggle is additive so prior selections stay. In single-
              // select mode (default), pass additive=false so selecting a
              // new item replaces the prior selection — both
              // `aria-selected` and the selected class are cleared on the
              // previously-selected items.
              this.selectionManager.toggle(focused, this.multiDrag)
            }
          }
        }
        break

      case 'Enter':
        e.preventDefault()
        if (this.isGrabbing) {
          this.drop()
        } else {
          this.grab()
        }
        break

      case 'Escape':
        e.preventDefault()
        if (this.isGrabbing) {
          this.cancelGrab()
        } else {
          this.selectionManager.clearSelection()
        }
        break

      case 'Home':
        e.preventDefault()
        if (!this.isGrabbing) {
          const items = this.zone.getItems()
          if (items.length > 0) {
            this.selectionManager.setFocus(items[0])
          }
        }
        break

      case 'End':
        e.preventDefault()
        if (!this.isGrabbing) {
          const items = this.zone.getItems()
          if (items.length > 0) {
            this.selectionManager.setFocus(items[items.length - 1])
          }
        }
        break

      case 'a':
        // Select all with Ctrl/Cmd+A
        if (e.ctrlKey || e.metaKey) {
          e.preventDefault()
          this.selectAll()
        }
        break
    }
  }

  /**
   * Handle focus events to sync with SelectionManager
   */
  private onFocus = (e: FocusEvent): void => {
    const target = e.target as HTMLElement

    // If a sortable item receives focus, update SelectionManager
    if (target.matches(this.draggableSelector)) {
      this.selectionManager.setFocus(target)
    }
  }

  /**
   * Handle click events for selection
   */
  private onClick = (e: MouseEvent): void => {
    const target = (e.target as HTMLElement).closest(
      this.draggableSelector
    ) as HTMLElement
    if (!target) return

    // With `multiDragKey` configured, selection is an explicit gesture:
    // modifier+click toggles, shift+click extends a range, and a PLAIN click
    // does nothing here — no selection, no focus steal — so the app keeps
    // its own plain-click semantics (e.g. activating/triggering the item).
    if (this.multiDragKey) {
      // Selection clicks follow the drag handle when one is configured.
      // Without this, a modifier-click on content nested inside the item
      // (including a nested sortable's own items) would bubble here and
      // toggle the OUTER item too.
      if (this.handle && !(e.target as HTMLElement).closest(this.handle)) {
        return
      }
      if (e.shiftKey && this.selectionManager.getLastSelected()) {
        e.preventDefault()
        const last = this.selectionManager.getLastSelected()
        if (last) this.selectionManager.selectRange(last, target)
      } else if (isModifierHeld(e, this.multiDragKey)) {
        e.preventDefault()
        this.selectionManager.toggle(target, true)
      }
      return
    }

    if (e.shiftKey && this.selectionManager.getLastSelected()) {
      // Range selection
      e.preventDefault()
      const lastSelected = this.selectionManager.getLastSelected()
      if (lastSelected) {
        this.selectionManager.selectRange(lastSelected, target)
      }
    } else if (e.ctrlKey || e.metaKey) {
      // Ctrl/Cmd+Click is the canonical "extend selection" modifier;
      // toggle additively so existing selections stay.
      e.preventDefault()
      this.selectionManager.toggle(target, true)
    } else if (this.multiDrag) {
      // When multiDrag is enabled, plain click toggles selection
      // additively.
      this.selectionManager.toggle(target, true)
    } else {
      // Single selection (unless clicking on already selected item)
      if (!this.selectionManager.isSelected(target)) {
        this.selectionManager.select(target)
      }
    }

    // Set focus to clicked item
    this.selectionManager.setFocus(target)
  }

  /**
   * Grab selected items for moving
   */
  private grab(): void {
    const selected = this.selectionManager.getSelected()
    if (selected.length === 0) {
      // If nothing selected, grab the focused item
      const focused = this.selectionManager.getFocused()
      if (focused) {
        this.selectionManager.select(focused)
        selected.push(focused)
      } else {
        return
      }
    }

    this.isGrabbing = true
    this.grabbedItems = selected
    this.originalIndices = selected.map((item) => this.zone.getIndex(item))

    // Add grabbing state
    selected.forEach((item) => {
      item.classList.add('sortable-grabbing')
      item.setAttribute('aria-grabbed', 'true')
    })

    // Start drag in global state
    const dragId = 'keyboard-drag'
    globalDragState.startDrag(
      dragId,
      selected,
      this.container,
      { zone: this.zone, events: this.events },
      this.groupName,
      this.originalIndices,
      this.events,
      this.controlled
    )

    if (this.controlled && this.ghostManager) {
      const anchor = selected[0]
      const placeholder = this.ghostManager.createPlaceholder(anchor, {
        dataIdAttr: this.dataIdAttr,
      })
      anchor.parentElement?.insertBefore(placeholder, anchor)
      this.hiddenDisplays = hideControlled(selected)
      // display:none drops focus from the grabbed item — park focus on the
      // container so arrow keys keep reaching our keydown listener.
      this.container.focus()
    }

    // Emit start event
    this.events.emit('start', {
      item: selected[0],
      items: selected,
      from: this.container,
      to: this.container,
      oldIndex: this.originalIndices[0],
      newIndex: this.originalIndices[0],
    })

    // Announce grab
    this.announce(
      `Grabbed ${selected.length} item${selected.length > 1 ? 's' : ''}. Use arrow keys to move, Enter to drop, Escape to cancel.`
    )
  }

  /**
   * Drop grabbed items at current position
   */
  private drop(): void {
    if (!this.isGrabbing) return

    // Remove grabbing state
    this.grabbedItems.forEach((item) => {
      item.classList.remove('sortable-grabbing')
      item.setAttribute('aria-grabbed', 'false')
    })

    if (this.controlled) {
      const anchor = this.grabbedItems[0]
      const count = this.grabbedItems.length
      const pending = globalDragState.getPending('keyboard-drag')
      // Restore the consumer's DOM BEFORE endDrag emits the intent events.
      this.ghostManager?.destroyPlaceholder()
      if (this.hiddenDisplays) {
        restoreControlledHidden(this.hiddenDisplays)
        this.hiddenDisplays = null
      }
      // Refocus the anchor BEFORE endDrag so end-event listeners can see
      // that focus sits on a dragged item (framework adapters use this to
      // re-focus by data-id after their re-render replaces the node).
      anchor?.focus()
      // endDrag emits unchoose + end from pending (intent-only).
      globalDragState.endDrag('keyboard-drag')
      this.announce(
        `Dropped ${count} item${count > 1 ? 's' : ''} at position ${(pending?.index ?? 0) + 1}`
      )
      this.isGrabbing = false
      this.grabbedItems = []
      this.originalIndices = []
      this.updateItemAttributes()
      return
    }

    // Get final position before cleanup
    const newIndex = this.zone.getIndex(this.grabbedItems[0])

    // End drag in global state
    const dragId = 'keyboard-drag'
    globalDragState.endDrag(dragId)

    // Emit unchoose event before end
    this.events.emit('unchoose', {
      item: this.grabbedItems[0],
      items: this.grabbedItems,
      from: this.container,
      to: this.container,
      oldIndex: this.originalIndices[0],
      newIndex: -1,
    })

    // Emit end event
    this.events.emit('end', {
      item: this.grabbedItems[0],
      items: this.grabbedItems,
      from: this.container,
      to: this.container,
      oldIndex: this.originalIndices[0],
      newIndex,
    })

    // Announce drop
    this.announce(
      `Dropped ${this.grabbedItems.length} item${this.grabbedItems.length > 1 ? 's' : ''} at position ${newIndex + 1}`
    )

    // Clear grab state before updating attributes so they reflect the new state
    this.isGrabbing = false
    this.grabbedItems = []
    this.originalIndices = []

    // Update ARIA attributes after drop
    this.updateItemAttributes()
  }

  /**
   * Cancel grab and restore original positions
   */
  private cancelGrab(): void {
    if (!this.isGrabbing) return

    if (this.controlled) {
      const anchor = this.grabbedItems[0]
      this.grabbedItems.forEach((item) => {
        item.classList.remove('sortable-grabbing')
        item.setAttribute('aria-grabbed', 'false')
      })
      this.ghostManager?.destroyPlaceholder()
      if (this.hiddenDisplays) {
        restoreControlledHidden(this.hiddenDisplays)
        this.hiddenDisplays = null
      }
      // Cleared pending → end reports newIndex = oldIndex (a no-op commit).
      globalDragState.clearPending('keyboard-drag')
      globalDragState.endDrag('keyboard-drag')
      anchor?.focus()
      this.announce('Move cancelled')
      this.isGrabbing = false
      this.grabbedItems = []
      this.originalIndices = []
      this.updateItemAttributes()
      return
    }

    // Restore original positions
    this.grabbedItems.forEach((item, i) => {
      const currentIndex = this.zone.getIndex(item)
      const originalIndex = this.originalIndices[i]
      if (currentIndex !== originalIndex) {
        this.zone.move(item, originalIndex)
      }
      item.classList.remove('sortable-grabbing')
      item.setAttribute('aria-grabbed', 'false')
    })

    // End drag in global state
    const dragId = 'keyboard-drag'
    globalDragState.endDrag(dragId)

    // Announce cancellation
    this.announce('Move cancelled')

    // Clear grab state before updating attributes so they reflect the new state
    this.isGrabbing = false
    this.grabbedItems = []
    this.originalIndices = []

    // Update ARIA attributes after restore
    this.updateItemAttributes()
  }

  /**
   * Controlled mode: arrow keys move the placeholder one visible position;
   * grabbed items stay hidden in place. Pending records the intent.
   */
  private moveGrabbedControlled(delta: -1 | 1): void {
    const placeholder = this.ghostManager?.getPlaceholderElement()
    if (!placeholder || placeholder.parentElement !== this.container) return

    const visible = this.zone.getVisibleItems(this.grabbedItems)
    const current = this.zone.getControlledIndex(placeholder, this.grabbedItems)

    if (delta === 1) {
      if (current >= visible.length) return
      this.container.insertBefore(placeholder, visible[current].nextSibling)
    } else {
      if (current <= 0) return
      this.container.insertBefore(placeholder, visible[current - 1])
    }

    const index = current + delta
    globalDragState.setPending('keyboard-drag', {
      zone: this.container,
      index,
    })
    this.announce(`Moved to position ${index + 1}`)
    this.updateItemAttributes()
  }

  /**
   * Move grabbed items up
   */
  private moveGrabbedUp(): void {
    if (!this.isGrabbing || this.grabbedItems.length === 0 || !this.sort) return

    if (this.controlled) {
      this.moveGrabbedControlled(-1)
      return
    }

    const firstItem = this.grabbedItems[0]
    const currentIndex = this.zone.getIndex(firstItem)

    if (currentIndex > 0) {
      // Move all grabbed items up by one position
      this.grabbedItems.forEach((item) => {
        const itemIndex = this.zone.getIndex(item)
        if (itemIndex > 0) {
          this.zone.move(item, itemIndex - 1)
        }
      })

      // Re-focus the grabbed item (DOM move can cause focus loss)
      firstItem.focus()

      // Announce move
      this.announce(`Moved to position ${currentIndex}`)

      // Update ARIA attributes after move
      this.updateItemAttributes()
    }
  }

  /**
   * Move grabbed items down
   */
  private moveGrabbedDown(): void {
    if (!this.isGrabbing || this.grabbedItems.length === 0 || !this.sort) return

    if (this.controlled) {
      this.moveGrabbedControlled(1)
      return
    }

    const lastItem = this.grabbedItems[this.grabbedItems.length - 1]
    const currentIndex = this.zone.getIndex(lastItem)
    const maxIndex = this.zone.getItems().length - 1

    if (currentIndex < maxIndex) {
      // Move all grabbed items down by one position (in reverse order)
      for (let i = this.grabbedItems.length - 1; i >= 0; i--) {
        const item = this.grabbedItems[i]
        const itemIndex = this.zone.getIndex(item)
        if (itemIndex < maxIndex) {
          this.zone.move(item, itemIndex + 1)
        }
      }

      // Re-focus the grabbed item (DOM move can cause focus loss)
      this.grabbedItems[0].focus()

      // Announce move
      const newIndex = this.zone.getIndex(this.grabbedItems[0])
      this.announce(`Moved to position ${newIndex + 1}`)

      // Update ARIA attributes after move
      this.updateItemAttributes()
    }
  }

  /**
   * Select all items
   */
  private selectAll(): void {
    const items = this.zone.getItems()
    items.forEach((item) => this.selectionManager.select(item, true))
    this.announce(`Selected all ${items.length} items`)
  }

  /**
   * Update ARIA attributes on sortable items
   */
  private updateItemAttributes(): void {
    const items = this.zone.getItems()
    const focused = this.selectionManager.getFocused()
    items.forEach((item, index) => {
      // Items use role="option" (not "listitem") because the container is
      // role="listbox". `aria-selected` is allowed on `option` but not on
      // `listitem`; `listbox` requires `option` children. This satisfies
      // axe's aria-required-children / aria-required-parent / aria-allowed-attr
      // rules (issue #40). `aria-grabbed` is also written below — it is
      // deprecated in WAI-ARIA 1.1 but kept for now for backward compatibility
      // with consumer code; modernisation tracked in the follow-up issue.
      item.setAttribute('role', 'option')
      item.setAttribute('aria-setsize', items.length.toString())
      item.setAttribute('aria-posinset', (index + 1).toString())

      // Preserve current selected/grabbed state instead of resetting
      const isSelected = this.selectionManager.isSelected(item)
      item.setAttribute('aria-selected', isSelected ? 'true' : 'false')

      const isGrabbed = this.isGrabbing && this.grabbedItems.includes(item)
      item.setAttribute('aria-grabbed', isGrabbed ? 'true' : 'false')

      // Focused item gets tabindex="0"; if nothing focused, first item does
      const isFocusTarget = focused ? item === focused : index === 0
      item.setAttribute('tabindex', isFocusTarget ? '0' : '-1')
    })
  }

  /**
   * Setup screen reader announcer
   */
  private setupAnnouncer(): void {
    // Use a single shared announcer for all instances
    const existingAnnouncer = document.querySelector('.sortable-announcer')
    if (existingAnnouncer) {
      this.announcer = existingAnnouncer as HTMLElement
      return
    }

    this.announcer = document.createElement('div')
    this.announcer.setAttribute('role', 'status')
    this.announcer.setAttribute('aria-live', 'assertive')
    this.announcer.setAttribute('aria-atomic', 'true')
    this.announcer.className = 'sr-only sortable-announcer'
    this.announcer.style.position = 'absolute'
    this.announcer.style.left = '-10000px'
    this.announcer.style.width = '1px'
    this.announcer.style.height = '1px'
    this.announcer.style.overflow = 'hidden'
    document.body.appendChild(this.announcer)
  }

  /**
   * Announce message to screen readers
   */
  public announce(message: string): void {
    if (this.announcer) {
      // Cancel any pending clear timeout
      if (this.announceTimer !== null) {
        window.clearTimeout(this.announceTimer)
      }
      this.announcer.textContent = message
      // Clear after a delay to allow re-announcement of same message
      this.announceTimer = window.setTimeout(() => {
        if (this.announcer) {
          this.announcer.textContent = ''
        }
        this.announceTimer = null
      }, 1000)
    }
  }

  /**
   * Cleanup
   */
  public destroy(): void {
    this.detach()
    if (this.isGrabbing) {
      this.cancelGrab()
    }
  }
}
