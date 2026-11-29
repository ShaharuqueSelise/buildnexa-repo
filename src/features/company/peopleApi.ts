// Company admin › People, Companies and Roles.
//
// Reads come in two layers so the page opens at once:
// 1. The company's records (people, partner companies, projects, memberships) straight from the
//    Data Gateway with the signed-in admin's token. The access rules let company admins and staff
//    read their own company's rows (docs/permissions/PERMISSIONS.md), so this needs no Function and
//    answers in well under a second.
// 2. What only IAM knows (whether the invitation was accepted, last sign-in, phone, language) from
//    the company-people Function's `list`, which also keeps OrgMember.status in step with IAM. It
//    waits in the Blocks run queue, so it fills in a moment after the list is on screen.
// Every write still goes through the Function, which checks the rules on the server.
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo } from "react";
import { blocksClient } from "../../lib/blocks/client";
import { FUNCTIONS, callFunction } from "../../lib/blocks/functions";
import { useCurrentUser } from "../profile/useCurrentUser";

export type Relation = "self" | "sub" | "design" | "owner" | "supplier";

export type Person = {
  ItemId: string;
  userId: string;
  email: string;
  firstName?: string;
  lastName?: string;
  displayName?: string;
  phone?: string;
  jobTitle?: string;
  companyId?: string;
  companyName?: string;
  companyRelation?: Relation;
  orgRole?: "staff" | "external";
  defaultRole?: string;
  isCompanyAdmin?: boolean;
  status?: "invited" | "active" | "deactivated" | "removed";
  invitedAt?: string;
  joinedAt?: string;
  // From IAM
  accountState?: string; // "Active" once the invitation was accepted, "PendingVerification" before
  lastLoggedInTime?: string;
  phoneNumber?: string;
  language?: string;
  isMe?: boolean;
};

export type Company = {
  ItemId: string;
  name: string;
  relation: Relation;
  brandColor?: string;
  tradeCodes?: string[];
  address?: { city?: string } | null;
};
export type PartnerRelation = Exclude<Relation, "self">;
export type CompanyInput = { name: string; tradeCodes: string[]; city: string };
export type Project = { ItemId: string; number: string; name: string; status?: string };
export type Membership = { ItemId: string; projectId: string; userId: string; orgMemberId?: string; role: string };

export type PeopleList = { people: Person[]; companies: Company[]; projects: Project[]; memberships: Membership[] };

export type InviteInput = {
  email: string;
  firstName: string;
  lastName: string;
  jobTitle?: string;
  companyId: string;
  defaultRole: string;
  projectIds: string[];
};

/**
 * The status the demo app shows: Active, Invited or Deactivated. IAM's account state wins once it
 * is known; until then the company record's own status stands in (it is kept in step with IAM by
 * the Function on every list).
 */
export function personStatus(p: Person): "Active" | "Invited" | "Deactivated" {
  if (p.status === "deactivated") return "Deactivated";
  if (p.accountState) return p.accountState === "Active" ? "Active" : "Invited";
  return p.status === "active" ? "Active" : "Invited";
}

// Both layers share the prefix, so a write invalidates them together.
const KEY = ["company", "people"] as const;
const RECORDS_KEY = [...KEY, "records"] as const;
const ACCOUNTS_KEY = [...KEY, "accounts"] as const;

type MembershipRow = Membership & { status?: string };
type CompanyRecord = Company & { isVoided?: boolean };

const RECORDS_QUERY = `query companyPeople($input: DynamicQueryInput) {
  getOrgMembers(input: $input) { items { ItemId userId email firstName lastName displayName phone jobTitle companyId companyName companyRelation orgRole defaultRole isCompanyAdmin status invitedAt joinedAt } }
  getCompanys(input: $input) { items { ItemId name relation brandColor isVoided tradeCodes address { city } } }
  getProjects(input: $input) { items { ItemId number name status } }
  getProjectMembers(input: $input) { items { ItemId projectId userId orgMemberId role status } }
}`;

type RecordsResponse = {
  data?: {
    getOrgMembers?: { items?: Person[] };
    getCompanys?: { items?: CompanyRecord[] };
    getProjects?: { items?: Project[] };
    getProjectMembers?: { items?: MembershipRow[] };
  };
  errors?: { message?: string }[];
};

/** Layer 1: the company's own rows, read with the admin's token (the gateway applies the company rules). */
async function loadRecords(): Promise<PeopleList> {
  const res = (await blocksClient.data.graphql({ operationName: "companyPeople", query: RECORDS_QUERY, variables: { input: { pageNo: 1, pageSize: 1000 } } })) as RecordsResponse;
  if (res.errors?.length) throw new Error(res.errors.map((e) => e.message).join("; "));
  const d = res.data ?? {};
  return {
    people: [...(d.getOrgMembers?.items ?? [])].sort((a, b) => (a.displayName ?? "").localeCompare(b.displayName ?? "")),
    companies: (d.getCompanys?.items ?? []).filter((c) => !c.isVoided),
    projects: (d.getProjects?.items ?? []).filter((p) => p.status !== "archived"),
    memberships: (d.getProjectMembers?.items ?? []).filter((m) => m.status !== "removed")
  };
}

const ACCOUNT_FIELDS = ["accountState", "lastLoggedInTime", "phoneNumber", "language"] as const;

/** Layer 2 on top of layer 1: IAM's account details per person, and the status the Function synced. */
function mergeAccounts(records: PeopleList, accounts: PeopleList | undefined, myUserId: string): PeopleList {
  const byId = new Map((accounts?.people ?? []).map((p) => [p.ItemId, p]));
  return {
    ...records,
    people: records.people.map((p) => {
      const a = byId.get(p.ItemId);
      const merged: Person = { ...p, isMe: p.userId === myUserId };
      if (a) {
        for (const f of ACCOUNT_FIELDS) if (a[f] !== undefined) (merged as Record<string, unknown>)[f] = a[f];
        if (a.status) merged.status = a.status;
      }
      return merged;
    })
  };
}

export function usePeople(enabled = true) {
  const me = useCurrentUser();
  const myUserId = String((me.data?.data as { itemId?: string } | undefined)?.itemId ?? "");
  const records = useQuery({ queryKey: RECORDS_KEY, queryFn: loadRecords, enabled });
  const accounts = useQuery({
    queryKey: ACCOUNTS_KEY,
    queryFn: () => callFunction<PeopleList>(FUNCTIONS.companyPeople, { action: "list" }),
    enabled,
    // A queued Function run is slow; don't repeat it on every focus or remount.
    staleTime: 60_000
  });
  const data = useMemo(() => (records.data ? mergeAccounts(records.data, accounts.data, myUserId) : undefined), [records.data, accounts.data, myUserId]);
  return {
    data,
    isLoading: records.isLoading,
    error: records.error,
    /** True while IAM's account details (status, last sign-in) are still on their way. */
    accountsLoading: accounts.isLoading,
    accountsError: accounts.error
  };
}

function useAction<I>(action: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: I) => callFunction<Record<string, unknown>>(FUNCTIONS.companyPeople, { action, ...input }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: KEY })
  });
}

export const useInvitePerson = () => useAction<InviteInput>("invite");
export const useSetDefaultRole = () => useAction<{ memberId: string; role: string }>("setDefaultRole");
export const useResendInvite = () => useAction<{ memberId: string }>("resend");
export const useDeactivate = () => useAction<{ memberId: string }>("deactivate");
export const useReactivate = () => useAction<{ memberId: string }>("reactivate");
/** Stories 3.1/3.2: make a staff member a company admin, or turn an admin back into staff with `role`. */
export const useSetAdmin = () => useAction<{ memberId: string; isAdmin: boolean; role?: string }>("setAdmin");

// Partner companies (spec: the company admin registers the outside companies its people come from).
export const useAddCompany = () => useAction<CompanyInput & { relation: PartnerRelation }>("addCompany");
export const useUpdateCompany = () => useAction<CompanyInput & { companyId: string }>("updateCompany");
export const useRemoveCompany = () => useAction<{ companyId: string }>("removeCompany");
