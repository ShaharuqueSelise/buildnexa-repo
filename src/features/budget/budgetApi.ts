// Budget (Block D, basic version): the project's cost codes, the original amount per cost code,
// the lock, and what change orders added (approved) or would add (pending). Everything is read and
// written through the budget Function (functions/budget): the project manager sees and edits the
// lines, the owner's representative sees totals by division only, nobody else sees the budget.
// Every write answers the fresh budget and lines, which go straight into the cache.
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { FUNCTIONS, FunctionRefused, callFunction } from "../../lib/blocks/functions";
import { projectCan } from "../../lib/permissions";
import { uiLocale } from "../../lib/region";

export type BudgetStatus = "draft" | "locked";

export type BudgetRow = {
  ItemId?: string;
  status: BudgetStatus;
  currency: string;
  originalAmount: number;
  approvedChanges: number;
  pendingChanges?: number;
  revisedAmount: number;
  lineCount: number;
  rev?: number;
  lockedAt?: string;
  lockedByName?: string;
};

export type BudgetLineRow = {
  ItemId: string;
  costCodeId: string;
  costCode: string;
  costCodeName: string;
  division: string;
  description: string;
  originalAmount: number;
  approvedChanges: number;
  pendingChanges: number;
  revisedAmount: number;
  projectedAmount: number;
  createdByChangeOrder: boolean;
};

export type CostCodeRow = { ItemId: string; code: string; name: string; division: string; isActive: boolean; sortOrder: number };

export type DivisionRow = { division: string; lineCount: number; originalAmount: number; approvedChanges: number; pendingChanges?: number; revisedAmount: number };

/** One change order line that is in a figure on the page (pending or approved). */
export type BudgetChange = { changeOrderId: string; number: string; title: string; type: "owner" | "internal"; status: "pending" | "approved"; costCodeId: string; costCode: string; amount: number; decidedAt: string; submittedAt: string };

export type OwnerOrder = { ItemId: string; number: string; title: string; status: string; total: number; submittedAt: string };

export type BudgetView = {
  role: string;
  archived: boolean;
  today: string;
  summaryOnly: boolean;
  can: { manage: boolean; lock: boolean; unlock: boolean; codes?: boolean };
  budget?: BudgetRow;
  lines?: BudgetLineRow[];
  costCodes?: CostCodeRow[];
  divisions: DivisionRow[];
  changes?: BudgetChange[];
  counts?: { approved: number; pending: number };
  ownerOrders?: OwnerOrder[];
};

export type ImportRow = { code: string; name?: string; division?: string; amount: string | number };

const key = (projectId?: string) => ["budget", projectId ?? ""];
const call = <T,>(body: Record<string, unknown>) => callFunction<T>(FUNCTIONS.budget, body);

/** Whether the signed-in role may open the Budget page at all (full or summary). */
export const mayViewBudget = (role?: string) => Boolean(role) && (projectCan(role, "budget.view") || projectCan(role, "budget.view_summary"));

export function useBudget(projectId?: string) {
  return useQuery({
    queryKey: key(projectId),
    queryFn: () => call<BudgetView>({ action: "get", projectId }),
    enabled: Boolean(projectId && FUNCTIONS.budget)
  });
}

type ActionBody =
  | { action: "saveCostCode"; costCodeId?: string; code: string; name: string; division?: string; isActive?: boolean }
  | { action: "seedCostCodes" }
  | { action: "saveLine"; costCodeId: string; originalAmount: string | number; description?: string }
  | { action: "removeLine"; lineId: string }
  | { action: "importLines"; rows: ImportRow[]; mode?: "merge" | "replace" }
  | { action: "lock" }
  | { action: "unlock"; reason: string };

export type ImportResult = { added: number; updated: number; unchanged: number; removed: number; kept: string[] };

/** Every write; the budget is read again afterwards so lines, totals and the lock agree. */
export function useBudgetAction(projectId?: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: ActionBody) => call<Partial<ImportResult> & { budget?: BudgetRow; lines?: BudgetLineRow[]; costCodes?: CostCodeRow[]; added?: number }>({ ...body, projectId }),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: key(projectId) });
      void queryClient.invalidateQueries({ queryKey: ["change-orders", projectId ?? ""] });
    }
  });
}

export const refusalText = (error: unknown, fallback: string) => (error instanceof FunctionRefused ? error.message : fallback);

/** Money as people read it: 1.250.000 € style for the budget's currency, whole units unless cents are there. */
export function money(v: number, currency = "EUR", compact = false): string {
  const hasCents = Math.round(v * 100) % 100 !== 0;
  return new Intl.NumberFormat(uiLocale(), { style: "currency", currency, maximumFractionDigits: compact ? 1 : hasCents ? 2 : 0, minimumFractionDigits: compact ? 0 : hasCents ? 2 : 0, notation: compact ? "compact" : "standard" }).format(v);
}

/** +12,000 € / −1,500 €: a change, signed. */
export function signed(v: number, currency = "EUR", compact = false): string {
  if (!v) return money(0, currency, compact);
  return `${v > 0 ? "+" : "−"}${money(Math.abs(v), currency, compact)}`;
}
