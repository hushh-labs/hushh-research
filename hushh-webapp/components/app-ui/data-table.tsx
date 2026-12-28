"use client";

import * as React from "react";
import {
  type ColumnDef,
  type ColumnFiltersState,
  type SortingState,
  type Row,
  flexRender,
  getCoreRowModel,
  getFilteredRowModel,
  getPaginationRowModel,
  getSortedRowModel,
  useReactTable,
} from "@tanstack/react-table";

import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Pagination,
  PaginationContent,
  PaginationEllipsis,
  PaginationItem,
  PaginationLink,
  PaginationNext,
  PaginationPrevious,
} from "@/components/ui/pagination";
import { Search } from "@/components/icons";
import { surfaceDataTableShellClassName } from "@hushh/morphy/ui/surfaces";
import { cn } from "@/lib/utils";
import { SearchClearButton } from "@/components/app-ui/search-clear-button";

function buildPaginationItems(
  currentPage: number,
  pageCount: number,
): Array<number | "ellipsis"> {
  if (pageCount <= 7) {
    return Array.from({ length: pageCount }, (_, index) => index + 1);
  }
  if (currentPage <= 4) {
    return [1, 2, 3, 4, 5, "ellipsis", pageCount];
  }
  if (currentPage >= pageCount - 3) {
    return [
      1,
      "ellipsis",
      pageCount - 4,
      pageCount - 3,
      pageCount - 2,
      pageCount - 1,
      pageCount,
    ];
  }
  return [
    1,
    "ellipsis",
    currentPage - 1,
    currentPage,
    currentPage + 1,
    "ellipsis",
    pageCount,
  ];
}

interface DataTableProps<TData, TValue> {
  columns: ColumnDef<TData, TValue>[];
  data: TData[];
  searchKey?: string;
  globalSearchKeys?: string[];
  searchPlaceholder?: string;
  filterKey?: string;
  filterOptions?: { label: string; value: string }[];
  filterPlaceholder?: string;
  onRowClick?: (
    row: TData,
    event: React.MouseEvent<HTMLTableRowElement> | React.KeyboardEvent<HTMLTableRowElement>,
  ) => void;
  initialPageSize?: number;
  pageSizeOptions?: number[];
  rowClassName?: (row: TData) => string;
  enableSearch?: boolean;
  tableContainerClassName?: string;
  tableClassName?: string;
  renderMobileCard?: (
    row: TData,
    context: { index: number; tableRow: Row<TData> },
  ) => React.ReactNode;
  density?: "default" | "compact";
  stickyHeader?: boolean;
  preserveMobilePaginationPosition?: boolean;
  /**
   * `false` shows every row in one continuous list instead of pages: no page
   * controls, the page scrolls on phones, and a wider screen scrolls inside the
   * table with the header kept in view. A list past ROW_LIMIT rows shows the
   * first ROW_LIMIT and one "Show all" button, so a very large list stays smooth.
   */
  paginate?: boolean;
}

const ROW_LIMIT = 200;

export function DataTable<TData, TValue>({
  columns,
  data,
  searchKey,
  globalSearchKeys,
  searchPlaceholder = "Search...",
  filterKey,
  filterOptions,
  filterPlaceholder = "Filter...",
  onRowClick,
  initialPageSize = 8,
  pageSizeOptions = [8, 16, 24],
  rowClassName,
  enableSearch = true,
  tableContainerClassName,
  tableClassName,
  renderMobileCard,
  density = "default",
  stickyHeader = false,
  preserveMobilePaginationPosition = false,
  paginate = true,
}: DataTableProps<TData, TValue>) {
  const [showAll, setShowAll] = React.useState(false);
  const mobilePaginationRef = React.useRef<HTMLElement>(null);
  const paginationAnchorRef = React.useRef<number | null>(null);
  const capturePaginationPosition = () => {
    if (preserveMobilePaginationPosition && mobilePaginationRef.current) {
      paginationAnchorRef.current = mobilePaginationRef.current.getBoundingClientRect().top;
    }
  };
  const [sorting, setSorting] = React.useState<SortingState>([]);
  const [columnFilters, setColumnFilters] = React.useState<ColumnFiltersState>(
    [],
  );
  const [searchTerm, setSearchTerm] = React.useState("");
  const [globalFilter, setGlobalFilter] = React.useState("");

  React.useEffect(() => {
    const timer = setTimeout(() => {
      setGlobalFilter(searchTerm);
    }, 300);
    return () => clearTimeout(timer);
  }, [searchTerm]);

  const normalizedSearchKeys = React.useMemo(
    () =>
      Array.from(
        new Set(
          (globalSearchKeys && globalSearchKeys.length > 0
            ? globalSearchKeys
            : searchKey
              ? [searchKey]
              : []
          )
            .map((key) => key.trim())
            .filter((key) => key.length > 0),
        ),
      ),
    [globalSearchKeys, searchKey],
  );

  const globalSearchFilterFn = React.useCallback(
    (row: Row<TData>, _columnId: string, filterValue: unknown) => {
      if (typeof filterValue !== "string") return true;
      const query = filterValue.trim().toLowerCase();
      if (!query) return true;

      const source = row.original as Record<string, unknown>;
      return normalizedSearchKeys.some((key) => {
        const value = source[key];
        if (value === null || value === undefined) return false;
        return String(value).toLowerCase().includes(query);
      });
    },
    [normalizedSearchKeys],
  );

  const normalizedPageSizeOptions = React.useMemo(
    () =>
      Array.from(new Set([initialPageSize, ...pageSizeOptions]))
        .filter((size) => Number.isFinite(size) && size > 0)
        .sort((a, b) => a - b),
    [initialPageSize, pageSizeOptions],
  );

  const table = useReactTable({
    data,
    columns,
    getCoreRowModel: getCoreRowModel(),
    ...(paginate ? { getPaginationRowModel: getPaginationRowModel() } : {}),
    getSortedRowModel: getSortedRowModel(),
    getFilteredRowModel: getFilteredRowModel(),
    onSortingChange: setSorting,
    onColumnFiltersChange: setColumnFilters,
    onGlobalFilterChange: setGlobalFilter,
    ...(normalizedSearchKeys.length > 0
      ? { globalFilterFn: globalSearchFilterFn }
      : {}),
    state: {
      sorting,
      columnFilters,
      globalFilter,
    },
    initialState: {
      pagination: {
        pageSize: initialPageSize,
      },
    },
  });

  React.useEffect(() => {
    table.setPageIndex(0);
  }, [globalFilter, columnFilters, table]);

  const filteredCount = table.getFilteredRowModel().rows.length;
  const pageIndex = table.getState().pagination.pageIndex;
  // Restore only an explicit mobile page-button action, after the new rows
  // commit. Absolute scroll offsets cannot preserve a footer across pages of
  // different heights (especially the shorter final page).
  React.useLayoutEffect(() => {
    const previousTop = paginationAnchorRef.current;
    paginationAnchorRef.current = null;
    const pagination = mobilePaginationRef.current;
    if (previousTop === null || !pagination || !pagination.getClientRects().length) return;
    const delta = pagination.getBoundingClientRect().top - previousTop;
    const scrollRoot = pagination.closest<HTMLElement>(
      '[data-profile-pane-scroll-root="true"], [data-app-scroll-root="true"]',
    );
    if (scrollRoot) {
      scrollRoot.scrollBy({ top: delta, behavior: "instant" });
    } else {
      window.scrollBy({ top: delta, behavior: "instant" });
    }
  }, [pageIndex]);
  const pageSize = table.getState().pagination.pageSize;
  const rangeStart = filteredCount === 0 ? 0 : pageIndex * pageSize + 1;
  const rangeEnd =
    filteredCount === 0
      ? 0
      : Math.min((pageIndex + 1) * pageSize, filteredCount);
  const pageCount = table.getPageCount();
  const currentPage = pageCount === 0 ? 0 : pageIndex + 1;
  const hasMultiplePages = paginate && pageCount > 1;
  const allRows = table.getRowModel().rows;
  const cappedRows = !paginate && !showAll && allRows.length > ROW_LIMIT;
  const rows = cappedRows ? allRows.slice(0, ROW_LIMIT) : allRows;

  const paginationItems = React.useMemo(
    () => buildPaginationItems(currentPage, pageCount),
    [currentPage, pageCount],
  );

  const compact = density === "compact";
  const resolvedTableShellClassName = cn("w-full", tableContainerClassName);

  return (
    <div
      className="w-full min-w-0 max-w-full space-y-[var(--data-table-controls-gap)]"
      data-no-route-swipe={hasMultiplePages ? "true" : undefined}
    >
      {(enableSearch || (filterKey && filterOptions)) && (
        <div className="flex flex-col gap-3 sm:flex-row">
          {enableSearch && (
            <div className="relative flex-1">
              <Search
                className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground"
                aria-hidden="true"
              />
              <Input
                type="search"
                spellCheck={false}
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="off"
                placeholder={searchPlaceholder}
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                className="cursor-text pl-9 pr-11 [&::-webkit-search-cancel-button]:appearance-none"
                aria-label="Search table"
              />
              <SearchClearButton
                visible={searchTerm.length > 0}
                label="Clear table search"
                onClear={() => setSearchTerm("")}
              />
            </div>
          )}

          {filterKey && filterOptions && (
            <Select
              value={
                (table.getColumn(filterKey)?.getFilterValue() as string) ??
                "all"
              }
              onValueChange={(value) =>
                table
                  .getColumn(filterKey)
                  ?.setFilterValue(value === "all" ? undefined : value)
              }
            >
              <SelectTrigger
                className="w-full sm:w-[200px] cursor-pointer"
                aria-label={filterPlaceholder}
              >
                <SelectValue placeholder={filterPlaceholder} />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all" className="cursor-pointer">
                  All
                </SelectItem>
                {filterOptions.map((option) => (
                  <SelectItem
                    key={option.value}
                    value={option.value}
                    className="cursor-pointer"
                  >
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </div>
      )}

      {renderMobileCard ? (
        <div className="grid w-full min-w-0 grid-cols-1 gap-3 md:hidden" data-slot="data-table-mobile-list">
          {rows.length ? (
            rows.map((row, index) =>
              paginate ? (
                <React.Fragment key={row.id}>
                  {renderMobileCard(row.original, { index, tableRow: row })}
                </React.Fragment>
              ) : (
                // The browser skips layout and paint for cards far off screen,
                // so a long continuous list still scrolls smoothly.
                <div
                  key={row.id}
                  className="[contain-intrinsic-size:auto_5.5rem] [content-visibility:auto]"
                >
                  {renderMobileCard(row.original, { index, tableRow: row })}
                </div>
              ),
            )
          ) : (
            <div className="rounded-[var(--app-card-radius-compact)] border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-default-solid)] px-4 py-8 text-center text-sm text-muted-foreground shadow-[var(--app-card-shadow-standard)]">
              No results found.
            </div>
          )}
        </div>
      ) : null}

      {renderMobileCard && hasMultiplePages ? (
        <nav
          ref={mobilePaginationRef}
          aria-label="Table pagination"
          aria-live="polite"
          aria-atomic="true"
          className="grid grid-cols-[1fr_auto_1fr] items-center gap-3 px-1 pt-1 text-sm text-muted-foreground md:hidden"
          data-no-route-swipe
          data-slot="data-table-mobile-pagination"
        >
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={!table.getCanPreviousPage()}
            onClick={() => {
              if (table.getCanPreviousPage()) {
                capturePaginationPosition();
                table.previousPage();
              }
            }}
            aria-label="Go to previous page"
            className="justify-self-start"
          >
            Previous
          </Button>
          <span className="whitespace-nowrap text-center font-medium text-foreground">
            Page {currentPage}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={!table.getCanNextPage()}
            onClick={() => {
              if (table.getCanNextPage()) {
                capturePaginationPosition();
                table.nextPage();
              }
            }}
            aria-label="Go to next page"
            className="justify-self-end"
          >
            Next
          </Button>
        </nav>
      ) : null}

      <div
        className={cn(
          surfaceDataTableShellClassName,
          // The Table primitive owns the one horizontal scroll region. Keep
          // the rounded surface as a clipping frame, not a second scroller.
          "w-full min-w-0 max-w-full overflow-hidden",
          renderMobileCard && "hidden md:block",
          // One list: on a wide screen the table scrolls on its own with the
          // header in view, and hands the scroll to the page at either end.
          !paginate &&
            "md:[&_[data-slot=table-container]]:max-h-[min(70vh,44rem)] md:[&_[data-slot=table-container]]:overflow-y-auto md:[&_[data-slot=table-container]]:overscroll-y-auto md:[&_[data-slot=table-container]]:scroll-pt-11",
          resolvedTableShellClassName,
        )}
        data-slot="surface-data-table-shell"
      >
        <Table className={tableClassName}>
          <TableHeader
            className={
              stickyHeader || !paginate
                ? "md:sticky md:top-0 z-20 border-b border-border bg-[color:var(--app-card-surface-sticky-header-solid)] [&_th]:bg-[color:var(--app-card-surface-sticky-header-solid)]"
                : undefined
            }
          >
            {table.getHeaderGroups().map((headerGroup) => (
              <TableRow key={headerGroup.id}>
                {headerGroup.headers.map((header) => (
                  <TableHead
                    key={header.id}
                    className={cn(
                      compact
                        ? "px-[max(10px,calc(var(--data-table-cell-px)-2px))] py-2 text-[13px] font-normal tracking-normal text-muted-foreground"
                        : "px-[var(--data-table-cell-px)] py-[calc(var(--data-table-cell-py)-1px)]",
                      header.column.getCanSort()
                        ? "cursor-pointer select-none"
                        : "",
                    )}
                    onClick={header.column.getToggleSortingHandler()}
                    tabIndex={header.column.getCanSort() ? 0 : undefined}
                    role={header.column.getCanSort() ? "button" : undefined}
                    aria-sort={
                      header.column.getCanSort()
                        ? header.column.getIsSorted() === "asc"
                          ? "ascending"
                          : header.column.getIsSorted() === "desc"
                            ? "descending"
                            : "none"
                        : undefined
                    }
                    onKeyDown={(e) => {
                      if (
                        header.column.getCanSort() &&
                        (e.key === "Enter" || e.key === " ")
                      ) {
                        e.preventDefault();

                        header.column.toggleSorting(
                          header.column.getIsSorted() === "asc",
                        );
                      }
                    }}
                  >
                    <span className="inline-flex items-center gap-1">
                      {header.isPlaceholder
                        ? null
                        : flexRender(
                            header.column.columnDef.header,
                            header.getContext(),
                          )}
                      {{
                        asc: "↑",
                        desc: "↓",
                      }[header.column.getIsSorted() as string] ?? null}
                    </span>
                  </TableHead>
                ))}
              </TableRow>
            ))}
          </TableHeader>
          <TableBody data-no-auto-fade="true">
            {rows.length ? (
              rows.map((row) => (
                <TableRow
                  key={row.id}
                  data-state={row.getIsSelected() && "selected"}
                  aria-selected={row.getIsSelected() || undefined}
                  tabIndex={onRowClick ? 0 : undefined}
                  role={onRowClick ? "button" : undefined}
                  onKeyDown={
                    onRowClick
                      ? (e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            onRowClick(row.original, e);
                          }
                        }
                      : undefined
                  }
                  className={cn(
                    onRowClick
                      ? "cursor-pointer transition-[background-color] duration-150 ease-out hover:bg-foreground/[0.045] active:bg-foreground/[0.065]"
                      : "transition-[background-color] duration-150 ease-out hover:bg-foreground/[0.032]",
                    rowClassName?.(row.original),
                  )}
                  onClick={
                    onRowClick
                      ? (event) => {
                          const target = event.target as HTMLElement | null;
                          if (target?.closest("button, a, input, select, textarea, [role='menuitem']")) {
                            return;
                          }
                          onRowClick(row.original, event);
                        }
                      : undefined
                  }
                >
                  {row.getVisibleCells().map((cell) => (
                    <TableCell
                      key={cell.id}
                      className={cn(
                        compact
                          ? "px-[max(10px,calc(var(--data-table-cell-px)-2px))] py-2.5 align-middle"
                          : "px-[var(--data-table-cell-px)] py-[var(--data-table-cell-py)]",
                      )}
                    >
                      {flexRender(
                        cell.column.columnDef.cell,
                        cell.getContext(),
                      )}
                    </TableCell>
                  ))}
                </TableRow>
              ))
            ) : (
              <TableRow>
                <TableCell
                  colSpan={columns.length}
                  className="h-24 px-[var(--data-table-cell-px)] text-center text-muted-foreground"
                >
                  No results found.
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </div>

      {cappedRows ? (
        <button
          type="button"
          className="ui-text-row-description mx-auto block min-h-11 px-4 text-muted-foreground"
          onClick={() => setShowAll(true)}
        >
          Show all {allRows.length}
        </button>
      ) : null}

      {hasMultiplePages && (
        <div
          className={cn(
            "flex flex-col gap-3 pt-2 sm:flex-row sm:items-center sm:justify-between min-w-0 max-w-full flex-wrap",
            renderMobileCard && "hidden md:flex",
          )}
        >
          <div
            aria-live="polite"
            aria-atomic="true"
            className="flex w-full flex-wrap items-center justify-between gap-3 text-xs text-muted-foreground sm:w-auto sm:justify-start sm:text-sm min-w-0 max-w-full"
            data-slot="data-table-range-controls"
          >
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="outline"
                  size="sm"
                  className="h-8 min-w-[64px] justify-between px-2 text-xs sm:min-w-[72px] sm:px-2.5 sm:text-sm"
                  data-no-route-swipe
                  aria-label="Rows per page"
                >
                  {table.getState().pagination.pageSize}
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start">
                {normalizedPageSizeOptions.map((size) => (
                  <DropdownMenuItem
                    key={size}
                    onSelect={() => table.setPageSize(size)}
                    className="cursor-pointer"
                  >
                    {size}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
            <span className="whitespace-nowrap text-right">
              Showing {rangeStart}-{rangeEnd} of {filteredCount}
            </span>
          </div>

          <div
            className="flex w-full flex-wrap items-center justify-between gap-3 sm:w-auto sm:justify-end min-w-0 max-w-full"
            data-slot="data-table-page-controls"
          >
            <Pagination className="mx-0 w-auto max-w-full overflow-x-auto">
              <PaginationContent
                data-no-route-swipe
                className="flex-wrap gap-1"
              >
                <PaginationItem>
                  <PaginationPrevious
                    href="#"
                    aria-disabled={!table.getCanPreviousPage()}
                    tabIndex={!table.getCanPreviousPage() ? -1 : undefined}
                    className={cn(
                      !table.getCanPreviousPage() &&
                        "pointer-events-none opacity-50",
                    )}
                    onClick={(event) => {
                      event.preventDefault();
                      if (table.getCanPreviousPage()) {
                        table.previousPage();
                      }
                    }}
                  />
                </PaginationItem>
                {paginationItems.map((item, index) =>
                  item === "ellipsis" ? (
                    <PaginationItem
                      key={`ellipsis-${index}`}
                      className="hidden md:flex"
                    >
                      <PaginationEllipsis />
                    </PaginationItem>
                  ) : (
                    <PaginationItem
                      key={item}
                      className={
                        item === currentPage ? undefined : "hidden md:flex"
                      }
                    >
                      <PaginationLink
                        href="#"
                        isActive={item === currentPage}
                        onClick={(event) => {
                          event.preventDefault();
                          table.setPageIndex(item - 1);
                        }}
                      >
                        {item}
                      </PaginationLink>
                    </PaginationItem>
                  ),
                )}
                <PaginationItem>
                  <PaginationNext
                    href="#"
                    aria-disabled={!table.getCanNextPage()}
                    tabIndex={!table.getCanNextPage() ? -1 : undefined}
                    className={cn(
                      !table.getCanNextPage() &&
                        "pointer-events-none opacity-50",
                    )}
                    onClick={(event) => {
                      event.preventDefault();
                      if (table.getCanNextPage()) {
                        table.nextPage();
                      }
                    }}
                  />
                </PaginationItem>
              </PaginationContent>
            </Pagination>
            <span className="whitespace-nowrap text-right text-xs text-muted-foreground sm:text-sm">
              Page {currentPage} of {pageCount}
            </span>
          </div>
        </div>
      )}
    </div>
  );
}
