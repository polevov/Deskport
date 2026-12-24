import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';

export interface UseAutoLoadListOptions {
  pageSize?: number;
  resetKey: string;
}

export function useAutoLoadList<T>(
  items: T[],
  { pageSize = 40, resetKey }: UseAutoLoadListOptions
) {
  const [visibleCount, setVisibleCount] = useState(pageSize);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const sentinelRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setVisibleCount(pageSize);
    if (scrollContainerRef.current) {
      scrollContainerRef.current.scrollTop = 0;
    }
  }, [resetKey, pageSize]);

  const totalCount = items.length;
  const effectiveVisible = Math.min(visibleCount, totalCount);
  const hasMore = effectiveVisible < totalCount;

  const loadMore = useCallback(() => {
    setVisibleCount((prev) => Math.min(prev + pageSize, totalCount));
  }, [pageSize, totalCount]);

  const showAll = useCallback(() => {
    setVisibleCount(totalCount);
  }, [totalCount]);

  useEffect(() => {
    const sentinel = sentinelRef.current;
    const root = scrollContainerRef.current;
    if (!sentinel || !hasMore) return;

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisibleCount((prev) => Math.min(prev + pageSize, totalCount));
        }
      },
      {
        root: root ?? null,
        rootMargin: '160px 0px',
        threshold: 0,
      }
    );

    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hasMore, pageSize, totalCount, effectiveVisible]);

  const visibleItems = useMemo(
    () => items.slice(0, effectiveVisible),
    [items, effectiveVisible]
  );

  return {
    visibleItems,
    visibleCount: effectiveVisible,
    totalCount,
    hasMore,
    loadMore,
    showAll,
    scrollContainerRef,
    sentinelRef,
  };
}

interface ListAutoLoadFooterProps {
  shown: number;
  total: number;
  hasMore: boolean;
  loadingMore?: boolean;
  onLoadMore: () => void;
  onShowAll?: () => void;
  nounLabel?: string;
  compact?: boolean;
}

export function ListAutoLoadFooter({
  shown,
  total,
  hasMore,
  loadingMore = false,
  onLoadMore,
  onShowAll,
  nounLabel = 'записей',
  compact = false,
}: ListAutoLoadFooterProps) {
  if (total === 0 && !loadingMore) return null;

  return (
    <div
      className={`flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 bg-slate-50/70 text-xs text-slate-500 ${
        compact ? 'px-3.5 py-2' : 'px-4 py-2.5 sm:px-5'
      }`}
    >
      <span className="tabular-nums">
        Показано <strong className="font-medium text-slate-700">{shown}</strong> из{' '}
        <strong className="font-medium text-slate-700">{total}</strong> {nounLabel}
      </span>

      <div className="flex items-center gap-2">
        {loadingMore && (
          <span className="inline-flex items-center gap-1.5 text-slate-500">
            <Loader2 className="h-3.5 w-3.5 animate-spin text-[#0052a5]" />
            Загрузка...
          </span>
        )}

        {hasMore && !loadingMore && (
          <>
            <button
              type="button"
              onClick={onLoadMore}
              className="rounded-md border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-100 whitespace-nowrap"
            >
              Показать ещё
            </button>
            {onShowAll && total > shown && (
              <button
                type="button"
                onClick={onShowAll}
                className="rounded-md px-2 py-1 text-xs font-medium text-[#0052a5] transition-colors hover:bg-[#eef4fb] whitespace-nowrap"
              >
                Показать все
              </button>
            )}
          </>
        )}

        {!hasMore && !loadingMore && total > 0 && (
          <span className="text-[11px] text-slate-400">Все записи загружены</span>
        )}
      </div>
    </div>
  );
}
