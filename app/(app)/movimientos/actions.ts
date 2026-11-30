"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { prisma } from "@/lib/db";
import { requireUser } from "@/lib/dal";
import { fail, zodError, type ActionState } from "@/lib/action";
import { assertOwned, OwnershipError, rateForDate } from "@/lib/guards";
import { recomputeDebtStatus } from "@/lib/debts";
import { applyTransactionToPockets, pocketFailure, revertTransactionPockets } from "@/lib/pockets";
import { recomputeReceivableStatus } from "@/lib/receivables";
import { parseISODate, toISODate } from "@/lib/utils";
import { insertTransaction } from "@/lib/transactions";
import { isoDate, transactionSchema } from "@/lib/validators";
import { z } from "zod";

function parseTransactionForm(formData: FormData) {
  const str = (k: string) => {
    const v = formData.get(k);
    return typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;
  };
  return transactionSchema.safeParse({
    type: str("type"),
    walletId: str("walletId"),
    amount: str("amount"),
    date: str("date"),
    categoryId: str("categoryId"),
    description: str("description"),
    businessId: str("businessId"),
    pocketId: str("pocketId"),
    distribute: str("distribute"),
  });
}

async function validateAndBuild(userId: string, formData: FormData) {
  const parsed = parseTransactionForm(formData);
  if (!parsed.success) return { error: zodError(parsed.error) };
  const data = parsed.data;

  try {
    await assertOwned(userId, {
      walletIds: [data.walletId],
      categoryId: data.categoryId,
      businessIds: [data.businessId],
    });
  } catch (e) {
    if (e instanceof OwnershipError) return { error: fail("Cuenta, categoría o negocio inválido") };
    throw e;
  }
  if (data.categoryId) {
    const cat = await prisma.category.findUnique({ where: { id: data.categoryId } });
    if (cat && cat.kind !== data.type) return { error: fail("La categoría no corresponde al tipo de movimiento") };
  }
  return { data };
}

type Built = NonNullable<Awaited<ReturnType<typeof validateAndBuild>>["data"]>;

/** Lleva el movimiento a los apartados elegidos; devuelve un error legible si no se pudo. */
async function moveToPockets(
  tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0],
  user: { id: string; displayCurrency: string },
  transactionId: string,
  data: Built,
  rate: string | null | undefined,
) {
  const [wallet, category] = await Promise.all([
    tx.wallet.findUniqueOrThrow({ where: { id: data.walletId }, select: { currencyCode: true } }),
    data.categoryId ? tx.category.findUnique({ where: { id: data.categoryId }, select: { name: true } }) : null,
  ]);
  await applyTransactionToPockets(tx, {
    userId: user.id,
    transactionId,
    type: data.type,
    amount: data.amount,
    currency: wallet.currencyCode,
    date: parseISODate(data.date),
    label: data.description || category?.name || "sin descripción",
    businessId: data.businessId ?? null,
    pocketId: data.pocketId,
    distribute: data.distribute,
    rate,
    cajaCurrency: user.displayCurrency,
  });
}

export async function createTransaction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  const user = await requireUser();
  const result = await validateAndBuild(user.id, formData);
  if (!result.data) return result.error;
  const { data } = result;
  // Tasa del día del movimiento (no la de hoy si se registra con fecha pasada)
  const rate = await rateForDate(user.preferredRateSource, data.date);

  try {
    await prisma.$transaction((tx) => insertTransaction(tx, user, data, rate));
  } catch (e) {
    return pocketFailure(e);
  }
  revalidatePath("/", "layout");
  return { ok: true, message: "Movimiento registrado" };
}

export async function updateTransaction(id: string, _prev: ActionState, formData: FormData): Promise<ActionState> {
  const user = await requireUser();
  const existing = await prisma.transaction.findFirst({ where: { id, userId: user.id } });
  if (!existing || (existing.type !== "INCOME" && existing.type !== "EXPENSE")) return fail("Movimiento no encontrado");
  const result = await validateAndBuild(user.id, formData);
  if (!result.data) return result.error;
  const { data } = result;
  // Un cobro o un pago de deuda no puede cambiar de tipo: dejaría de contar en su registro
  if ((existing.receivableId || existing.debtId) && data.type !== existing.type) {
    return fail("Este movimiento es un cobro o pago de una deuda: no puede cambiar de tipo");
  }

  // Si cambia la fecha se usa la tasa del nuevo día; si no, la que ya tenía
  const rate =
    toISODate(existing.date) === data.date && existing.rateVesPerUsd
      ? { rateVesPerUsd: existing.rateVesPerUsd.toString(), rateSource: existing.rateSource }
      : await rateForDate(user.preferredRateSource, data.date);
  try {
    await prisma.$transaction(async (tx) => {
      await tx.transaction.update({
        where: { id },
        data: {
          walletId: data.walletId,
          type: data.type,
          amount: data.amount,
          date: parseISODate(data.date),
          categoryId: data.categoryId ?? null,
          description: data.description ?? "",
          businessId: data.businessId ?? null,
          ...rate,
        },
      });
      // Se rehace lo que el movimiento hizo en los apartados con los datos nuevos
      await revertTransactionPockets(tx, id);
      await moveToPockets(tx, user, id, data, rate.rateVesPerUsd);
      if (existing.receivableId) await recomputeReceivableStatus(existing.receivableId, tx);
      if (existing.debtId) await recomputeDebtStatus(existing.debtId, tx);
    });
  } catch (e) {
    return pocketFailure(e);
  }
  revalidatePath("/", "layout");
  redirect("/movimientos");
}

const detailsSchema = z.object({ date: isoDate, description: z.string().trim().max(200).optional() });

/**
 * Edita la fecha y la descripción de un movimiento que no es ingreso ni gasto (transferencias,
 * préstamos, cobros, pagos de deuda, ajustes). El monto y la cuenta se gestionan desde su registro.
 * En una transferencia se mueven juntas sus dos partes y su comisión.
 */
export async function updateMovementDetails(id: string, _prev: ActionState, formData: FormData): Promise<ActionState> {
  const user = await requireUser();
  const existing = await prisma.transaction.findFirst({ where: { id, userId: user.id } });
  if (!existing || existing.type === "INCOME" || existing.type === "EXPENSE") return fail("Movimiento no encontrado");
  const parsed = detailsSchema.safeParse({
    date: formData.get("date") ?? undefined,
    description: formData.get("description") ?? undefined,
  });
  if (!parsed.success) return zodError(parsed.error);
  const { date: isoNewDate, description = "" } = parsed.data;
  const date = parseISODate(isoNewDate);
  const dateChanged = toISODate(existing.date) !== isoNewDate;
  const isTransfer = !!existing.transferGroupId && existing.type.startsWith("TRANSFER");

  await prisma.$transaction(async (db) => {
    if (isTransfer) {
      const group = await db.transaction.findMany({
        where: { userId: user.id, transferGroupId: existing.transferGroupId },
        select: { id: true, type: true },
      });
      const parts = group.filter((t) => t.type.startsWith("TRANSFER")).map((t) => t.id);
      const fees = group.filter((t) => !t.type.startsWith("TRANSFER")).map((t) => t.id);
      // La tasa de una transferencia es la que se aplicó de verdad: no cambia con la fecha
      await db.transaction.updateMany({ where: { id: { in: parts } }, data: { date, description } });
      if (fees.length) {
        await db.transaction.updateMany({
          where: { id: { in: fees } },
          data: { date, ...(description && { description: `Comisión: ${description}` }) },
        });
      }
      if (dateChanged) {
        await db.pocketMovement.updateMany({ where: { sourceTransactionId: { in: group.map((t) => t.id) } }, data: { date } });
      }
    } else {
      // Si cambia la fecha se usa la tasa del nuevo día
      const rate = dateChanged ? await rateForDate(user.preferredRateSource, isoNewDate) : {};
      await db.transaction.update({ where: { id }, data: { date, description, ...rate } });
      if (dateChanged) await db.pocketMovement.updateMany({ where: { sourceTransactionId: id }, data: { date } });
    }
  });
  revalidatePath("/", "layout");
  redirect("/movimientos");
}

/** Movimientos que solo se borran desde su préstamo (borrarlos sueltos dejaría la deuda descuadrada). */
const LOAN_ORIGIN_TYPES = ["LOAN_OUT", "LOAN_IN"];

export async function deleteTransaction(id: string) {
  const user = await requireUser();
  const tx = await prisma.transaction.findFirst({ where: { id, userId: user.id } });
  if (!tx || LOAN_ORIGIN_TYPES.includes(tx.type)) return;
  // Lo que el movimiento metió o sacó de los apartados se borra con él (en cascada)
  await prisma.$transaction(async (db) => {
    if (tx.transferGroupId && tx.type.startsWith("TRANSFER")) {
      // Las dos partes de la transferencia y su comisión (la comisión sola se puede borrar aparte)
      await db.transaction.deleteMany({ where: { userId: user.id, transferGroupId: tx.transferGroupId } });
    } else {
      await db.transaction.delete({ where: { id } });
    }
    if (tx.receivableId) await recomputeReceivableStatus(tx.receivableId, db);
    if (tx.debtId) await recomputeDebtStatus(tx.debtId, db);
  });
  revalidatePath("/", "layout");
}

/** Pone una categoría a varios ingresos o gastos a la vez (solo a los del mismo tipo que la categoría). */
export async function bulkCategorize(ids: string[], categoryId: string): Promise<ActionState> {
  const user = await requireUser();
  if (!Array.isArray(ids) || !ids.length || ids.length > 500 || typeof categoryId !== "string") return fail("Elige movimientos");
  const category = await prisma.category.findFirst({ where: { id: categoryId, userId: user.id } });
  if (!category) return fail("Categoría no encontrada");
  const { count } = await prisma.transaction.updateMany({
    where: { userId: user.id, id: { in: ids.filter((v) => typeof v === "string") }, type: category.kind },
    data: { categoryId: category.id },
  });
  revalidatePath("/", "layout");
  const skipped = ids.length - count;
  return {
    ok: true,
    message: `${count} ${count === 1 ? "movimiento categorizado" : "movimientos categorizados"}${
      skipped ? ` · ${skipped} no son ${category.kind === "INCOME" ? "ingresos" : "gastos"}` : ""
    }`,
  };
}
