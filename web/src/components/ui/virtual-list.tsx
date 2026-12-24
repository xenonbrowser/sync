import * as React from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { cn } from "@/lib/utils";

export interface VirtualListProps<T> {
  items: T[];
  estimateSize: number;
  getItemKey: (item: T, index: number) => string | number;
  renderItem: (item: T, index: number) => React.ReactNode;
  overscan?: number;
  /** Maximum rows rendered on the first pre-measurement pass (and in non-layout DOM tests). */
  initialRenderCount?: number;
  className?: string;
  listClassName?: string;
  /** Extra attributes of the scrolling box and of each row, for a list that can be operated. */
  boxProps?: React.ComponentProps<"div">;
  rowProps?: (item: T, index: number) => React.ComponentProps<"li"> & Record<`data-${string}`, string | undefined>;
  /** The row to keep in view. */
  activeIndex?: number;
}

/** Smooth virtualized list backed by @tanstack/react-virtual for large Vault, device, and folder lists. */
export function VirtualList<T>({
  items,
  estimateSize,
  getItemKey,
  renderItem,
  overscan = 10,
  initialRenderCount = 50,
  className,
  listClassName,
  boxProps,
  rowProps,
  activeIndex = -1,
}: VirtualListProps<T>) {
  const parentRef = React.useRef<HTMLDivElement>(null);

  // oxlint-disable-next-line react/incompatible-library -- TanStack Virtual returns an imperative virtualizer instance by design.
  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => estimateSize,
    getItemKey: (index) => getItemKey(items[index], index),
    overscan,
  });

  const virtualItems = virtualizer.getVirtualItems();
  React.useEffect(() => {
    if (activeIndex >= 0) virtualizer.scrollToIndex(activeIndex);
  }, [activeIndex, virtualizer]);
  const box = {
    ...boxProps,
    ref: parentRef,
    className: cn("overflow-y-auto rounded-xn-lg border border-xn-border bg-xn-surface-glass/50", className),
  };
  // In an operated list the rows belong to the box, which has the role.
  const listRole = boxProps?.role && "presentation";

  // Keep the first pre-measurement render (and non-layout DOM tests) bounded with valid <li> rows.
  if (virtualItems.length === 0 && items.length > 0) {
    return (
      <div {...box}>
        <ul data-xn-list="" role={listRole} className={cn("m-0 list-none p-0", listClassName)}>
          {items.slice(0, initialRenderCount).map((item, index) => {
            const row = rowProps?.(item, index);
            return (
              <li
                key={getItemKey(item, index)}
                {...row}
                className={cn("border-t border-xn-border-subtle first:border-t-0", row?.className)}
              >
                {renderItem(item, index)}
              </li>
            );
          })}
        </ul>
      </div>
    );
  }

  return (
    <div {...box}>
      <ul
        role={listRole}
        data-xn-list=""
        className={cn("relative m-0 w-full list-none p-0", listClassName)}
        style={{ height: `${virtualizer.getTotalSize()}px` }}
      >
        {virtualItems.map((virtualRow) => {
          const item = items[virtualRow.index];
          const row = rowProps?.(item, virtualRow.index);
          return (
            <li
              key={virtualRow.key}
              {...row}
              data-index={virtualRow.index}
              ref={virtualizer.measureElement}
              className={cn(
                "absolute top-0 start-0 w-full border-t border-xn-border-subtle first:border-t-0",
                row?.className,
              )}
              style={{ transform: `translateY(${virtualRow.start}px)` }}
            >
              {renderItem(item, virtualRow.index)}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
