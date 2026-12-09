import "server-only";
import { prisma } from "@/lib/db";
import { getMonthlyPlan } from "@/lib/fixed-reserve";
import { convert, dec, Decimal, type DecimalLike } from "@/lib/money";
import { monthRange } from "@/lib/utils";

type PocketInfo = {
  id: string;
  name: string;
  color: string;
  isMain: boolean;
  isFixedReserve: boolean;
  percent: Decimal | null;
  archived: boolean;
};

export type DistributionShare = { pocketId: string; amount: Decimal };

export type DistributionEntry = {
  groupId: string;
  date: Date;
  label: string;
  /** Lo que entró, en la divisa de la vista */
  amount: Decimal;
  /** Ingreso (o sueldo de un negocio): se reparte según el plan. Cobro (devolución, préstamo recibido): no */
  kind: "income" | "collection";
  /** A qué apartado fue cada parte (incluye lo que se quedó en la Caja) */
  shares: DistributionShare[];
};

export type DistributionRow = {
  pocket: PocketInfo;
  /** Lo que le llegó por el reparto de los ingresos del mes */
  received: Decimal;
  /** Lo que le llegó de cobros (devoluciones, préstamos recibidos), que no se reparten */
  collected: Decimal;
  /** % real sobre los ingresos del mes */
  percent: Decimal;
  /** Lo que le tocaba según el plan actual; null si no tiene regla (se llena a mano) */
  expected: Decimal | null;
  expectedPercent: Decimal | null;
  /** Neto de lo que se apartó o liberó a mano (incluye traspasos entre apartados) */
  manual: Decimal;
  /** Lo que salió por gastos del mes */
  spent: Decimal;
};

/**
 * Reparto de un mes para un dueño (Personal si `businessId` es null): cuánto entró (ingresos y sueldos
 * de tus negocios, que se reparten; cobros, que no), a qué apartado fue cada parte y cómo se compara
 * con el plan.
 *
 * Se reconstruye con los movimientos de apartados: cada entrada es un grupo de movimientos ligado a un
 * movimiento de cuenta (o a un sueldo de un negocio). Su primer movimiento positivo en un apartado del
 * dueño es lo que entró; los demás positivos del grupo son lo que se repartió. Lo que no se repartió se
 * quedó donde entró (normalmente la Caja).
 *
 * El plan usado para comparar es el actual (ingreso fijo, gastos fijos y % de hoy), no el de ese mes.
 */
export async function getMonthDistribution(
  userId: string,
  businessId: string | null,
  month: string,
  currency: string,
  rate: DecimalLike | null | undefined,
) {
  const { start, end } = monthRange(month);
  const pockets = await prisma.pocket.findMany({
    where: { userId, businessId },
    select: { id: true, name: true, color: true, isMain: true, isFixedReserve: true, percent: true, archived: true, currencyCode: true },
    orderBy: { createdAt: "asc" },
  });
  const byId = new Map(pockets.map((p) => [p.id, p]));
  const toCur = (amount: DecimalLike, pocketId: string) => {
    try {
      return convert(amount, byId.get(pocketId)!.currencyCode, currency, rate);
    } catch {
      return new Decimal(0);
    }
  };

  const [movements, ownerPays] = await Promise.all([
    prisma.pocketMovement.findMany({
      where: { pocketId: { in: pockets.map((p) => p.id) }, date: { gte: start, lt: end } },
      select: {
        id: true,
        pocketId: true,
        amount: true,
        date: true,
        groupId: true,
        description: true,
        createdAt: true,
        sourceTransaction: { select: { type: true, description: true } },
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    }),
    prisma.ownerPay.findMany({ where: { userId }, select: { groupId: true, month: true, business: { select: { name: true } } } }),
  ]);
  const payByGroup = new Map(ownerPays.map((p) => [p.groupId, p]));

  // Grupos que traen dinero nuevo: ligados a un ingreso/cobro, o a un sueldo de un negocio
  const groups = new Map<string, typeof movements>();
  for (const m of movements) {
    if (!m.groupId) continue;
    const list = groups.get(m.groupId) ?? [];
    list.push(m);
    groups.set(m.groupId, list);
  }

  const entries: DistributionEntry[] = [];
  const incomeMovementIds = new Set<string>();
  for (const [groupId, list] of groups) {
    const pay = payByGroup.get(groupId);
    const entry = list.find((m) => m.amount.gt(0));
    if (!entry || (!entry.sourceTransaction && !pay)) continue;
    // Un gasto también tiene grupo, pero nunca entra dinero: el primer positivo descarta esos casos
    if (entry.sourceTransaction && entry.sourceTransaction.type === "EXPENSE") continue;
    for (const m of list) incomeMovementIds.add(m.id);

    const amount = toCur(entry.amount, entry.pocketId);
    const shares = new Map<string, Decimal>();
    let given = new Decimal(0);
    for (const m of list) {
      if (m === entry || !m.amount.gt(0)) continue;
      const value = toCur(m.amount, m.pocketId);
      shares.set(m.pocketId, (shares.get(m.pocketId) ?? new Decimal(0)).add(value));
      given = given.add(value);
    }
    const kept = amount.sub(given);
    if (kept.gt(0.004)) shares.set(entry.pocketId, (shares.get(entry.pocketId) ?? new Decimal(0)).add(kept));

    const label = pay
      ? `Sueldo de ${pay.business.name}`
      : entry.sourceTransaction?.description || (entry.sourceTransaction?.type === "INCOME" ? "Ingreso" : "Cobro");
    entries.push({
      groupId,
      date: entry.date,
      label,
      amount,
      kind: pay || entry.sourceTransaction?.type === "INCOME" ? "income" : "collection",
      shares: [...shares].map(([pocketId, value]) => ({ pocketId, amount: value })),
    });
  }
  entries.sort((a, b) => b.date.getTime() - a.date.getTime());

  const sumOf = (list: DistributionEntry[]) => list.reduce((acc, e) => acc.add(e.amount), new Decimal(0));
  const incomes = entries.filter((e) => e.kind === "income");
  const collections = entries.filter((e) => e.kind === "collection");
  const income = sumOf(incomes);
  const pct = (value: Decimal) => (income.gt(0) ? value.div(income).mul(100) : new Decimal(0));

  // Lo que el plan de hoy le daría a cada apartado con lo que entró
  const plan = await getMonthlyPlan(prisma, userId, businessId, currency, rate);
  const fixedExpected = plan.fixedWithBuffer.gt(0)
    ? plan.income.gt(0)
      ? Decimal.min(income.mul(Decimal.min(1, plan.fixedWithBuffer.div(plan.income))), plan.fixedWithBuffer)
      : Decimal.min(income, plan.fixedWithBuffer)
    : null;

  const rows: DistributionRow[] = pockets.map((p) => {
    const share = (list: DistributionEntry[]) =>
      list.reduce((acc, e) => acc.add(e.shares.find((s) => s.pocketId === p.id)?.amount ?? 0), new Decimal(0));
    const received = share(incomes);
    const collected = share(collections);
    let manual = new Decimal(0);
    let spent = new Decimal(0);
    for (const m of movements) {
      if (m.pocketId !== p.id || incomeMovementIds.has(m.id)) continue;
      const value = toCur(m.amount, m.pocketId);
      if (m.sourceTransaction?.type === "EXPENSE") spent = spent.add(value.neg());
      else if (!m.sourceTransaction) manual = manual.add(value);
      // Otros movimientos ligados a cuentas (p. ej. pagos de deudas) cuentan como gasto
      else spent = spent.add(value.neg());
    }
    const expected = p.isFixedReserve
      ? fixedExpected
      : !p.isMain && p.percent?.gt(0)
        ? income.mul(p.percent).div(100)
        : null;
    return {
      pocket: { ...p, percent: p.percent ? dec(p.percent) : null },
      received,
      collected,
      percent: pct(received),
      expected,
      expectedPercent: expected ? pct(expected) : null,
      manual,
      spent,
    };
  });

  // La Caja se queda lo que el plan no reparte
  const caja = rows.find((r) => r.pocket.isMain);
  if (caja && income.gt(0)) {
    const planned = rows.reduce((acc, r) => (r === caja ? acc : acc.add(r.expected ?? 0)), new Decimal(0));
    caja.expected = Decimal.max(0, income.sub(planned));
    caja.expectedPercent = pct(caja.expected);
  }

  const visible = rows.filter(
    (r) => !r.pocket.archived || !r.received.isZero() || !r.collected.isZero() || !r.manual.isZero() || !r.spent.isZero(),
  );
  const rank = (r: DistributionRow) => (r.pocket.isFixedReserve ? 0 : r.pocket.percent?.gt(0) ? 1 : r.pocket.isMain ? 3 : 2);
  visible.sort((a, b) => rank(a) - rank(b));

  return {
    month,
    /** Ingresos del mes (lo que se reparte según el plan) */
    income,
    /** Cobros del mes (devoluciones, préstamos recibidos): entran pero no se reparten */
    collected: sumOf(collections),
    entries,
    rows: visible,
    /** Meta mensual de gastos fijos (con colchón), en la divisa de la vista */
    fixedGoal: plan.fixedWithBuffer,
    pocketNames: Object.fromEntries(pockets.map((p) => [p.id, { name: p.name, color: p.color }])),
  };
}

export type MonthDistribution = Awaited<ReturnType<typeof getMonthDistribution>>;
