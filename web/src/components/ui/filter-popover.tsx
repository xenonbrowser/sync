import * as React from "react";
import { useTranslation } from "react-i18next";
import { SlidersHorizontal, X } from "lucide-react";
import Select, { type SelectOption } from "@/components/Select";
import { Badge } from "@/components/ui/badge";
import { Button, IconActionButton } from "@/components/ui/button";
import { SearchInput } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

export interface FilterFacet {
  id: string;
  label: string;
  value: string;
  options: SelectOption<string>[];
  onChange: (next: string) => void;
}

export interface FilterConfig {
  search?: string;
  searchPlaceholder?: string;
  onSearchChange?: (next: string) => void;
  facets?: FilterFacet[];
  onClearAll?: () => void;
}

function useActiveChips(config: FilterConfig) {
  const { t } = useTranslation();
  const activeChips: Array<{ id: string; label: string; onRemove: () => void }> = [];
  if (config.search?.trim() && config.onSearchChange) {
    const clearSearch = config.onSearchChange;
    activeChips.push({
      id: "search",
      label: `${t("layout.search")}: ${config.search.trim()}`,
      onRemove: () => clearSearch(""),
    });
  }
  for (const facet of config.facets ?? []) {
    if (facet.value) {
      const optLabel = facet.options.find((o) => o.value === facet.value)?.label ?? facet.value;
      activeChips.push({
        id: facet.id,
        label: `${facet.label}: ${optLabel}`,
        onRemove: () => facet.onChange(""),
      });
    }
  }
  return activeChips;
}

/** Single-icon filter trigger that opens a search & facet popup, paired with removable active filter chips. */
export function FilterPopover({
  config,
  tone = "subtle",
  chips = true,
}: {
  config: FilterConfig;
  tone?: "subtle" | "ghost";
  /** False where `FilterChips` shows them in another place. */
  chips?: boolean;
}) {
  const { t } = useTranslation();
  const baseId = React.useId();
  const activeChips = useActiveChips(config);

  return (
    <div className="flex flex-wrap items-center gap-2">
      <Popover>
        <Tooltip>
          <TooltipTrigger asChild>
            <PopoverTrigger asChild>
              <Button variant={`icon-${tone}`} size="icon" aria-label={t("layout.filter")} className="relative">
                <SlidersHorizontal aria-hidden="true" />
                {activeChips.length > 0 && (
                  <span
                    aria-hidden="true"
                    className="absolute top-1.5 end-1.5 h-2 w-2 rounded-xn-pill bg-xn-accent shadow-[0_0_0.45rem_var(--xn-color-accent)]"
                  />
                )}
              </Button>
            </PopoverTrigger>
          </TooltipTrigger>
          <TooltipContent>{t("layout.filter")}</TooltipContent>
        </Tooltip>
        <PopoverContent align="start" className="w-80">
          {config.onSearchChange && (
            <div className="flex flex-col gap-1.5">
              <Label htmlFor={`${baseId}-search`}>{t("layout.search")}</Label>
              <SearchInput
                id={`${baseId}-search`}
                value={config.search ?? ""}
                onChange={(e) => config.onSearchChange?.(e.target.value)}
                onClear={() => config.onSearchChange?.("")}
                placeholder={config.searchPlaceholder ?? t("layout.search")}
                aria-label={config.searchPlaceholder ?? t("layout.search")}
              />
            </div>
          )}
          {(config.facets ?? []).map((facet) => (
            <div key={facet.id} className="flex flex-col gap-1.5">
              <Label htmlFor={`${baseId}-${facet.id}`}>{facet.label}</Label>
              <Select
                id={`${baseId}-${facet.id}`}
                size="compact"
                ariaLabel={facet.label}
                value={facet.value}
                options={[{ value: "", label: t("layout.all") }, ...facet.options]}
                onChange={facet.onChange}
              />
            </div>
          ))}
          {activeChips.length > 0 && config.onClearAll && (
            <div className="flex justify-end border-t border-xn-border-subtle pt-2">
              <IconActionButton
                label={t("layout.clearFilters")}
                tone="ghost"
                size="icon-sm"
                onClick={config.onClearAll}
              >
                <X aria-hidden="true" />
              </IconActionButton>
            </div>
          )}
        </PopoverContent>
      </Popover>

      {chips && <FilterChips config={config} />}
    </div>
  );
}

/** The active filters, each with a button that removes it. */
export function FilterChips({ config, className }: { config: FilterConfig; className?: string }) {
  const { t } = useTranslation();
  const activeChips = useActiveChips(config);
  if (activeChips.length === 0) return null;
  return (
    <div className={cn("flex min-w-0 flex-wrap items-center gap-2", className)}>
      {activeChips.map((chip) => (
        <Badge key={chip.id} tone="info" className="max-w-full gap-1.5 pe-1">
          <span className="truncate">{chip.label}</span>
          <button
            type="button"
            aria-label={t("layout.removeFilter", { filter: chip.label })}
            onClick={chip.onRemove}
            className="relative inline-flex h-4 w-4 cursor-pointer items-center justify-center rounded-xn-pill text-current hover:bg-xn-accent-subtle focus-visible:outline-2 focus-visible:outline-transparent focus-visible:shadow-[var(--xn-focus-ring)] before:pointer-events-none before:absolute before:content-[''] [@media(pointer:coarse)]:before:h-11 [@media(pointer:coarse)]:before:w-11"
          >
            <X aria-hidden="true" className="h-3 w-3" />
          </button>
        </Badge>
      ))}
    </div>
  );
}
