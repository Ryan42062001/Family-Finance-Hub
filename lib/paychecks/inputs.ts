// FFH-P12: assembles the per-paycheck plan's inputs from data the caller loaded fresh on the server (the Money
// Priority Engine snapshot and its plan view, P09 bills, P11 set-asides, pay schedules). Pure and read-only: it copies
// values into new objects and never changes the snapshot, the plan or any bill.
import { createHash } from "node:crypto";
import type { MoneyPrioritySnapshot } from "../calculations/money-priority-snapshot.ts";
import type { PlanResult } from "../plan/plan-result.ts";
import type { BillInput } from "../bills/bills-view.ts";
import { MAX_CENTS, monthlyEquivalentCents } from "../bills/schedule.ts";
import { PaycheckDataError, type IncomeFact, type PaycheckPlanInput, type PlanStepFact, type SetAsideFact, type SpendingTreatment } from "./plan.ts";
import type { PaySchedule } from "./schedule.ts";

// An engine dollar figure -> exact cents, refusing anything that is not a whole, finite, in-range cent amount.
// Compare the original value with the canonical dollar value reconstructed from the candidate integer cents. This
// keeps the tolerance independent of magnitude: cent-aligned values at MAX_CENTS round-trip to the same Number, while
// a distinct extreme sub-cent value cannot borrow a larger relative tolerance. The tiny fixed allowance is only for
// ordinary arithmetic noise such as 0.1 + 0.2.
export const SUB_CENT_TOLERANCE = 1e-6;
function dollarsToCanonicalCents(value: number, maximum: number): number {
  if (!Number.isFinite(value) || value < 0) throw new PaycheckDataError("Invalid amount");
  const cents = Math.round(value * 100);
  const canonicalDollars = cents / 100;
  const distanceFromCanonicalCents = Math.abs(value - canonicalDollars) * 100;
  if (!Number.isSafeInteger(cents) || cents > maximum || distanceFromCanonicalCents > SUB_CENT_TOLERANCE) throw new PaycheckDataError("Invalid amount");
  return cents;
}
export const dollarsToCents = (value: number): number => dollarsToCanonicalCents(value, MAX_CENTS);

// A plan step can be derived from several valid stored rows and therefore exceed one database money field. Keep the
// same exact-cent rule, but allow the full safe-integer aggregate range rather than applying the per-row limit.
export const aggregateDollarsToCents = (value: number): number => dollarsToCanonicalCents(value, Number.MAX_SAFE_INTEGER);

export function incomeFacts(snapshot: MoneyPrioritySnapshot): IncomeFact[] {
  const people = new Map(snapshot.people.map((p) => [p.id, p.displayName]));
  return snapshot.income.map((i) => ({
    id: i.id, name: i.name, ownerName: i.ownerPersonId ? people.get(i.ownerPersonId) ?? null : null,
    monthlyCents: dollarsToCents(i.monthlyTakeHomeAmount), isActive: i.isActive, isVariable: i.isVariable,
  }));
}

export function expenseTreatments(snapshot: MoneyPrioritySnapshot): Map<string, SpendingTreatment> {
  return new Map(snapshot.expenses.map((e) => [e.id, e.cashFlowTreatment === "required" ? "required" : "discretionary"]));
}

// The plan's steps exactly as Your plan shows them (same rank order and the same cent amounts), only those with a
// monthly amount. null when no plan could be worked out.
export function planSteps(plan: PlanResult): PlanStepFact[] | null {
  if (!plan.ok) return null;
  return plan.view.steps
    .filter((s) => s.monthlyAmount !== null && s.monthlyAmount > 0)
    .map((s) => ({ id: s.id, rank: s.rank, title: s.title, stateLabel: s.stateLabel, monthlyCents: aggregateDollarsToCents(s.monthlyAmount as number) }))
    .sort((a, b) => a.rank - b.rank);
}

function planNeedsInformation(plan: PlanResult): string[] {
  if (!plan.ok) return [];
  return plan.view.missing.flatMap((group) => group.items.map((item) => item.text));
}

// The engine snapshot and Bills loader are independent RLS reads. Refuse a mixed-time view when their shared
// expense/debt facts differ; otherwise a concurrent edit could combine old recommendations with new bills and invent
// a surplus that existed in neither coherent state. Due dates/reminders are Bills-only facts and do not participate.
export function assertBillsMatchSnapshot(snapshot: MoneyPrioritySnapshot, bills: BillInput[]): void {
  const expected = new Map<string, { kind: "expense" | "debt"; name: string; monthlyCents: number }>();
  for (const expense of snapshot.expenses) expected.set(expense.id, { kind: "expense", name: expense.name, monthlyCents: dollarsToCents(expense.monthlyAmount) });
  for (const debt of snapshot.debts) expected.set(debt.id, { kind: "debt", name: debt.name, monthlyCents: dollarsToCents(debt.minimumPayment) });
  if (expected.size !== bills.length) throw new PaycheckDataError("Financial data changed while loading");
  for (const bill of bills) {
    const fact = expected.get(bill.id);
    const monthlyCents = monthlyEquivalentCents(bill.paymentCents, bill.kind === "debt" ? "monthly" : bill.recurrence);
    if (!fact || fact.kind !== bill.kind || fact.name !== bill.name || fact.monthlyCents !== monthlyCents) {
      throw new PaycheckDataError("Financial data changed while loading");
    }
  }
}

// A Bills read cannot share a database transaction with the canonical engine loader through the hosted client. Read
// the complete engine snapshot on both sides of that independent request and require exact stability. Comparing the
// full normalized contract catches changes (essential/discretionary treatment, balances, insurance facts, etc.) that
// may alter recommendations even when a bill's monthly equivalent happens to stay the same.
export function assertMoneySnapshotUnchanged(before: MoneyPrioritySnapshot, after: MoneyPrioritySnapshot): void {
  if (JSON.stringify(before) !== JSON.stringify(after)) throw new PaycheckDataError("Financial data changed while loading");
}

export function assemblePaycheckInput(args: {
  today: string; snapshot: MoneyPrioritySnapshot; plan: PlanResult; bills: BillInput[]; schedules: PaySchedule[]; setAsides: SetAsideFact[];
}): PaycheckPlanInput {
  assertBillsMatchSnapshot(args.snapshot, args.bills);
  return {
    today: args.today,
    incomes: incomeFacts(args.snapshot),
    schedules: args.schedules,
    bills: args.bills,
    expenseTreatment: expenseTreatments(args.snapshot),
    steps: planSteps(args.plan),
    planNeedsInformation: planNeedsInformation(args.plan),
    setAsides: args.setAsides,
  };
}

// Fingerprint of the income facts a schedule form was shown with. The save is refused ("changed") when the income was
// edited in the meantime, so a schedule is never saved against a stale picture of its income.
export function incomeFingerprint(income: { id: string; name: string; monthlyCents: number; isActive: boolean; isVariable: boolean }): string {
  return createHash("sha256").update(JSON.stringify([income.id, income.name, income.monthlyCents, income.isActive, income.isVariable])).digest("hex").slice(0, 32);
}
