import { Suspense } from "react";
import Link from "next/link";
import { PageSkeleton } from "@/components/page-skeleton";
import { notFound, redirect } from "next/navigation";
import { Trash2 } from "lucide-react";
import { ActionForm, ConfirmButton, SubmitButton } from "@/components/action-form";
import { TYPE_LABELS } from "@/components/transaction-list";
import { TransactionForm } from "@/components/transaction-form";
import { Card, Field, Input, PageHeader } from "@/components/ui";
import { prisma } from "@/lib/db";
import { requireUser } from "@/lib/dal";
import { getCurrentRates, pickRate, serializeRates } from "@/lib/rates";
import { getBusinesses, getCategories, getPocketChoices, getWalletsWithBalance } from "@/lib/queries";
import { formatMoney } from "@/lib/money";
import { toISODate, todayISO } from "@/lib/utils";
import { deleteTransaction, updateMovementDetails, updateTransaction } from "../actions";

async function EditarMovimientoPageContent({ params }: PageProps<"/movimientos/[id]">) {
  const { id } = await params;
  const user = await requireUser();
  const tx = await prisma.transaction.findFirst({
    where: { id, userId: user.id },
    include: {
      wallet: { select: { name: true, currencyCode: true } },
      receivable: { select: { counterparty: true } },
      debt: { select: { counterparty: true } },
      business: { select: { name: true, color: true } },
      pocketMovements: {
        where: { groupId: { not: null } },
        include: { pocket: { select: { isMain: true, businessId: true } } },
        orderBy: { createdAt: "asc" },
      },
    },
  });
  if (!tx) notFound();
  if (tx.type !== "INCOME" && tx.type !== "EXPENSE") return <EditDetails tx={tx} userId={user.id} />;
  const rates = await getCurrentRates();
  const [wallets, categories, businesses, pockets] = await Promise.all([
    getWalletsWithBalance(user.id, { includeArchived: true }),
    getCategories(user.id),
    getBusinesses(user.id),
    getPocketChoices(user.id, pickRate(rates, user.preferredRateSource)),
  ]);

  // Qué apartado se eligió al registrarlo: el primer movimiento de apartado que generó
  const first = tx.pocketMovements[0];
  const pocketId = !first
    ? ""
    : first.pocket.isMain && first.pocket.businessId === tx.businessId
      ? "auto"
      : first.pocketId;
  // En un ingreso, las salidas de una Caja solo las genera el reparto automático
  const distributed = !first || tx.pocketMovements.some((m) => m.amount.isNegative());

  async function deleteAndReturn() {
    "use server";
    await deleteTransaction(id);
    redirect("/movimientos");
  }

  return (
    <>
      <PageHeader
        title="Editar movimiento"
        actions={
          <ConfirmButton action={deleteAndReturn} confirm="¿Borrar este movimiento?" variant="danger" className="w-full">
            <Trash2 className="size-4" />
            Borrar
          </ConfirmButton>
        }
      />
      <Card className="max-w-2xl">
        <TransactionForm
          action={updateTransaction.bind(null, tx.id)}
          wallets={wallets.map((w) => ({ id: w.id, name: w.name, currencyCode: w.currencyCode }))}
          categories={categories.map((c) => ({ id: c.id, name: c.name, kind: c.kind }))}
          businesses={businesses.map((b) => ({ id: b.id, name: b.name, color: b.color }))}
          pockets={pockets}
          today={todayISO()}
          rates={serializeRates(rates)}
          rateSource={user.preferredRateSource}
          defaults={{
            type: tx.type as "INCOME" | "EXPENSE",
            walletId: tx.walletId,
            amount: tx.amount.toFixed(2),
            date: toISODate(tx.date),
            categoryId: tx.categoryId,
            description: tx.description,
            businessId: tx.businessId,
            pocketId,
            distribute: distributed,
          }}
          submitLabel="Guardar cambios"
        />
      </Card>
    </>
  );
}

/** Transferencias, préstamos, cobros, pagos y ajustes: solo se edita la fecha y la descripción. */
async function EditDetails({
  tx,
  userId,
}: {
  userId: string;
  tx: {
    id: string;
    type: string;
    amount: { toString(): string };
    date: Date;
    description: string;
    transferGroupId: string | null;
    wallet: { name: string; currencyCode: string };
    receivable: { counterparty: string } | null;
    debt: { counterparty: string } | null;
    business: { name: string; color: string } | null;
    rateVesPerUsd: { toString(): string } | null;
  };
}) {
  const isTransfer = !!tx.transferGroupId && tx.type.startsWith("TRANSFER");
  const counterparty = (tx.receivable ?? tx.debt)?.counterparty;
  // En una transferencia se muestran sus dos partes y la comisión
  const group = isTransfer
    ? await prisma.transaction.findMany({
        where: { userId, transferGroupId: tx.transferGroupId },
        select: { type: true, amount: true, wallet: { select: { name: true, currencyCode: true } } },
      })
    : [];
  const out = group.find((t) => t.type === "TRANSFER_OUT");
  const into = group.find((t) => t.type === "TRANSFER_IN");
  const fee = group.find((t) => !t.type.startsWith("TRANSFER"));
  const money = (t: { amount: { toString(): string }; wallet: { currencyCode: string } }) =>
    formatMoney(t.amount.toString(), t.wallet.currencyCode, { sign: false });
  const manageHref = tx.receivable ? "/por-cobrar" : tx.debt ? "/deudas" : null;
  // Un préstamo se borra desde su registro, junto con sus cobros o pagos
  const canDelete = tx.type !== "LOAN_OUT" && tx.type !== "LOAN_IN";
  const txId = tx.id; // la action solo debe capturar el id, no el objeto entero
  async function deleteAndReturn() {
    "use server";
    await deleteTransaction(txId);
    redirect("/movimientos");
  }
  return (
    <>
      <PageHeader
        title="Editar movimiento"
        description={TYPE_LABELS[tx.type]}
        actions={
          canDelete && (
            <ConfirmButton
              action={deleteAndReturn}
              confirm={isTransfer ? "Se borrarán las dos partes de la transferencia. ¿Continuar?" : "¿Borrar este movimiento?"}
              variant="danger"
              className="w-full"
            >
              <Trash2 className="size-4" />
              Borrar
            </ConfirmButton>
          )
        }
      />
      <Card className="max-w-2xl">
        <dl className="mb-5 grid grid-cols-1 gap-x-6 gap-y-3 rounded-xl border border-border bg-background p-4 text-sm sm:grid-cols-2">
          {isTransfer && out && into ? (
            <>
              <Detail label="Sale de" value={out.wallet.name} sub={money(out)} />
              <Detail label="Llega a" value={into.wallet.name} sub={money(into)} />
              {fee && <Detail label="Comisión" value={money(fee)} sub={`Cobrada en ${fee.wallet.name}`} />}
            </>
          ) : (
            <>
              <Detail label="Cuenta" value={tx.wallet.name} />
              <Detail label="Monto" value={money(tx)} />
              {counterparty && <Detail label="Persona" value={counterparty} />}
            </>
          )}
          {tx.business && <Detail label="Negocio" value={tx.business.name} />}
          {tx.rateVesPerUsd && (
            <Detail label="Tasa" value={`${formatMoney(tx.rateVesPerUsd.toString(), "VES", { sign: false })} por USD`} />
          )}
        </dl>
        <ActionForm action={updateMovementDetails.bind(null, tx.id)} resetOnSuccess={false} className="flex flex-col gap-4">
          <Field label="Fecha">
            <Input name="date" type="date" defaultValue={toISODate(tx.date)} required />
          </Field>
          <Field label="Descripción">
            <Input name="description" defaultValue={tx.description} maxLength={200} />
          </Field>
          <p className="text-xs text-muted">
            {isTransfer
              ? "Se actualizan las dos partes de la transferencia y su comisión. "
              : ""}
            El monto y la cuenta no se pueden cambiar aquí
            {manageHref ? (
              <>
                {"; gestiónalo desde "}
                <Link href={manageHref} className="underline">
                  {tx.receivable ? "Por cobrar" : "Deudas"}
                </Link>
                .
              </>
            ) : (
              isTransfer ? "; si están mal, borra la transferencia y regístrala de nuevo." : "."
            )}
          </p>
          <SubmitButton>Guardar cambios</SubmitButton>
        </ActionForm>
      </Card>
    </>
  );
}

function Detail({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted">{label}</dt>
      <dd className="truncate font-medium">{value}</dd>
      {sub && <dd className="tabular truncate text-xs text-muted">{sub}</dd>}
    </div>
  );
}

export default function EditarMovimientoPage(props: PageProps<"/movimientos/[id]">) {
  return (
    <Suspense fallback={<PageSkeleton />}>
      <EditarMovimientoPageContent {...props} />
    </Suspense>
  );
}
