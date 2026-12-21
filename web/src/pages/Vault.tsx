import { useDeferredValue, useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { History, Lock, RefreshCw, Search } from "lucide-react";
import type { VaultSearch } from "@/api/schemas";
import { PageHeader } from "@/components/PageHeader";
import UnlockForm from "@/components/UnlockForm";
import { Alert } from "@/components/ui/alert";
import { IconActionButton } from "@/components/ui/button";
import { FilterPopover } from "@/components/ui/filter-popover";
import { LoadingSkeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { VirtualList } from "@/components/ui/virtual-list";
import { VaultBookmarksPanel, VaultEmpty, VaultEntry, VaultTabsPanel } from "@/components/VaultViews";
import { useLockVaultAction } from "@/hooks/use-session-actions";
import { cleanSearchPatch } from "@/hooks/use-url-table-state";
import { errorText } from "@/i18n/errors";
import { formatDateTime, formatNumber } from "@/i18n/format";
import { devicesQueryOptions } from "@/lib/query";
import { loadVault, useUnlocked, useVaultState } from "@/vault/store";
import type { VaultData, VaultVisit } from "@/vault/types";
import { filterHistory, searchTerms } from "@/vault/view";

type VaultTab = "bookmarks" | "history" | "tabs";

function HistoryPanel({ history, terms }: { history: VaultVisit[]; terms: string[] }) {
  const { t } = useTranslation();
  const matches = useMemo(() => filterHistory(history, terms), [history, terms]);

  if (history.length === 0) return <VaultEmpty text={t("vault.noHistory")} icon={<History aria-hidden="true" />} />;
  if (matches.length === 0) return <VaultEmpty text={t("vault.noResults")} icon={<Search aria-hidden="true" />} />;
  return (
    <VirtualList
      items={matches}
      estimateSize={72}
      getItemKey={(v, i) => `${v.t}-${i}`}
      className="max-h-[36rem]"
      renderItem={(v) => (
        <div data-xn-row="interactive">
          <VaultEntry title={v.title} url={v.url} meta={formatDateTime(new Date(v.t))} />
        </div>
      )}
    />
  );
}

function VaultView({ data, loadedAt }: { data: VaultData; loadedAt: number }) {
  const { t } = useTranslation();
  const search = useSearch({ from: "/_app/vault" });
  const navigate = useNavigate({ from: "/vault" });
  const tab: VaultTab = search.tab ?? "bookmarks";
  // Plaintext decrypted-vault searches stay strictly in component memory (never URL/history/logs).
  const [query, setQuery] = useState("");
  const deferred = useDeferredValue(query);
  const terms = useMemo(() => searchTerms(deferred), [deferred]);

  const devicesQuery = useQuery(devicesQueryOptions);
  const deviceNames = useMemo(() => new Map((devicesQuery.data ?? []).map((d) => [d.id, d.name])), [devicesQuery.data]);

  function updateTab(nextTab: VaultTab) {
    void navigate({
      search: (prev) => cleanSearchPatch<VaultSearch>(prev, { tab: nextTab }, { tab: "bookmarks" }),
      replace: true,
    });
  }

  const tabs: Array<{ id: VaultTab; label: string; count: number }> = [
    { id: "bookmarks", label: t("vault.tabBookmarks"), count: data.bookmarks.length },
    { id: "history", label: t("vault.tabHistory"), count: data.history.length },
    { id: "tabs", label: t("vault.tabTabs"), count: data.tabs.length },
  ];

  return (
    <div className="flex flex-col gap-4">
      <p className="m-0 text-xs text-xn-text-muted">
        {t("vault.readOnly")} {t("vault.loadedAt", { when: formatDateTime(new Date(loadedAt)) })}
      </p>
      {data.unreadable > 0 && (
        <Alert tone="warning">{t("vault.unreadableNote", { n: formatNumber(data.unreadable) })}</Alert>
      )}
      {data.incomplete > 0 && (
        <Alert tone="warning">{t("vault.incompleteNote", { n: formatNumber(data.incomplete) })}</Alert>
      )}
      <FilterPopover
        config={{
          search: query,
          searchPlaceholder: t("vault.searchPlaceholder"),
          onSearchChange: setQuery,
          onClearAll: () => setQuery(""),
        }}
      />
      <Tabs value={tab} onValueChange={(v) => updateTab(v as VaultTab)}>
        <TabsList>
          {tabs.map((item) => (
            <TabsTrigger key={item.id} value={item.id}>
              <span>{item.label}</span>
              <span className="text-xs tabular-nums text-xn-text-muted">{formatNumber(item.count)}</span>
            </TabsTrigger>
          ))}
        </TabsList>
        <TabsContent value="bookmarks">
          <VaultBookmarksPanel data={data} terms={terms} />
        </TabsContent>
        <TabsContent value="history">
          <HistoryPanel history={data.history} terms={terms} />
        </TabsContent>
        <TabsContent value="tabs">
          <VaultTabsPanel data={data} terms={terms} deviceNames={deviceNames} />
        </TabsContent>
      </Tabs>
    </div>
  );
}

export default function Vault() {
  const { t } = useTranslation();
  const unlocked = useUnlocked();
  const state = useVaultState();
  const handleLockVault = useLockVaultAction();

  // Unlocked with nothing loaded yet (just signed in, or just unlocked).
  useEffect(() => {
    if (unlocked && state.status === "idle") loadVault();
  }, [unlocked, state.status]);

  return (
    <section data-xn-section="">
      <PageHeader
        title={t("vault.title")}
        actions={
          unlocked ? (
            <>
              <IconActionButton
                label={t("vault.refresh")}
                disabled={state.status === "loading"}
                aria-busy={state.status === "loading" || undefined}
                onClick={() => loadVault()}
              >
                <RefreshCw aria-hidden="true" />
              </IconActionButton>
              <IconActionButton label={t("vault.lock")} tooltipAlign="end" onClick={handleLockVault}>
                <Lock aria-hidden="true" />
              </IconActionButton>
            </>
          ) : undefined
        }
      />

      {!unlocked ? (
        <UnlockForm />
      ) : state.status === "ready" ? (
        <VaultView data={state.data} loadedAt={state.loadedAt} />
      ) : state.status === "unsupported" ? (
        <Alert role="alert" tone="warning">
          {t("vault.unsupported")}
        </Alert>
      ) : state.status === "error" ? (
        <div className="flex flex-col items-start gap-3">
          <Alert role="alert" tone="error">
            {errorText(state.error)}
          </Alert>
          <IconActionButton label={t("vault.retry")} tone="subtle" onClick={() => loadVault()}>
            <RefreshCw aria-hidden="true" />
          </IconActionButton>
        </div>
      ) : (
        <LoadingSkeleton label={t("vault.loading")} rows={4} />
      )}
    </section>
  );
}
