// Buat / reset akun demo berisi data contoh (fiktif): `npm run seed:demo`
// Butuh SEED_PASSWORD. Username default "demo" (ubah lewat argumen).
// Akun demo yang sudah ada direset total: password, semua data, dan sesinya.
import "dotenv/config";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "../src/db/schema";
import { usernameSchema } from "../src/features/auth/schema";
import { ensureDefaultCategories } from "../src/features/categories/defaults";
import { firstOnOrAfter } from "../src/features/recurring/schedule";
import { hashPassword, PASSWORD_MIN_LENGTH } from "../src/lib/auth/password";
import { currentMonth, shiftMonth, wibDateKey } from "../src/lib/dates";

const rp = (n: number) => Math.round(n) * 100; // rupiah → sen
const pad = (n: number) => String(n).padStart(2, "0");
const MONTHS = 6;

/** PRNG tetap supaya hasil seed bisa diulang. */
function rng(seed: number) {
  return () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
}

async function main() {
  const username = usernameSchema.parse(process.argv[2] ?? "demo");
  if (!username.startsWith("demo"))
    throw new Error('Username akun demo harus diawali "demo" (datanya dihapus saat reset)');
  const password = process.env.SEED_PASSWORD ?? "";
  if (password.length < PASSWORD_MIN_LENGTH)
    throw new Error(`Set SEED_PASSWORD, minimal ${PASSWORD_MIN_LENGTH} karakter`);

  const now = new Date();
  const today = wibDateKey(now);
  const month = currentMonth(now);
  const at = (key: string, time = "12:00") => new Date(`${key}T${time}:00+07:00`);
  const dayOffset = (days: number) => wibDateKey(new Date(now.getTime() + days * 86_400_000));

  const client = postgres(process.env.DATABASE_URL!, { max: 1 });
  const db = drizzle(client, { schema, casing: "snake_case" });
  try {
    const passwordHash = await hashPassword(password);
    const count = await db.transaction(async (tx) => {
      const [old] = await tx
        .select({ id: schema.users.id })
        .from(schema.users)
        .where(eq(schema.users.username, username));
      if (old) {
        // urutan penting: FK restrict ke dompet & kategori
        await tx.delete(schema.investmentTxns).where(eq(schema.investmentTxns.userId, old.id));
        await tx.delete(schema.recurringRules).where(eq(schema.recurringRules.userId, old.id));
        await tx.delete(schema.transactions).where(eq(schema.transactions.userId, old.id));
        await tx.delete(schema.users).where(eq(schema.users.id, old.id));
      }

      const [{ id: userId }] = await tx
        .insert(schema.users)
        .values({ username, passwordHash })
        .returning({ id: schema.users.id });
      await ensureDefaultCategories(tx, userId);
      const cats = await tx.select().from(schema.categories).where(eq(schema.categories.userId, userId));
      const cat = (name: string, kind: schema.CategoryKind = "expense") => {
        const c = cats.find((x) => x.name === name && x.kind === kind);
        if (!c) throw new Error(`Kategori "${name}" tidak ada`);
        return c.id;
      };

      const walletRows = await tx
        .insert(schema.wallets)
        .values([
          {
            userId,
            name: "Bank Utama",
            type: "bank",
            initialBalance: rp(8_500_000),
            icon: "landmark",
            color: "blue",
            sortOrder: 0,
          },
          {
            userId,
            name: "Tabungan",
            type: "bank",
            initialBalance: rp(12_000_000),
            icon: "piggy-bank",
            color: "emerald",
            sortOrder: 1,
          },
          {
            userId,
            name: "E-Wallet",
            type: "ewallet",
            initialBalance: rp(350_000),
            icon: "smartphone",
            color: "sky",
            sortOrder: 2,
          },
          {
            userId,
            name: "Tunai",
            type: "cash",
            initialBalance: rp(400_000),
            icon: "banknote",
            color: "amber",
            sortOrder: 3,
          },
        ])
        .returning({ id: schema.wallets.id });
      const [bank, savings, ewallet, cash] = walletRows.map((w) => w.id);

      const txns: (typeof schema.transactions.$inferInsert)[] = [];
      const add = (t: Omit<typeof schema.transactions.$inferInsert, "userId">) => {
        if (t.occurredAt <= now) txns.push({ userId, ...t });
      };
      const spend = (walletId: string, name: string, amount: number, occurredAt: Date, note: string) =>
        add({ type: "expense", walletId, categoryId: cat(name), amount: rp(amount), occurredAt, note });

      const rand = rng(20261230);
      const between = (min: number, max: number, step = 1000) => Math.round((min + rand() * (max - min)) / step) * step;
      const pick = <T>(xs: T[]) => xs[Math.floor(rand() * xs.length)];

      for (let i = MONTHS - 1; i >= 0; i--) {
        const m = shiftMonth(month, -i);
        const d = (n: number) => `${m}-${pad(n)}`;
        add({
          type: "income",
          walletId: bank,
          categoryId: cat("Gaji", "income"),
          amount: rp(9_500_000),
          occurredAt: at(d(1), "09:00"),
          note: "Gaji bulanan",
        });
        if (i % 2 === 0)
          add({
            type: "income",
            walletId: bank,
            categoryId: cat("Usaha & Freelance", "income"),
            amount: rp(between(800_000, 2_000_000, 50_000)),
            occurredAt: at(d(12), "15:30"),
            note: "Proyek desain web",
          });
        add({
          type: "transfer",
          walletId: bank,
          toWalletId: savings,
          amount: rp(1_500_000),
          occurredAt: at(d(2), "08:00"),
          note: "Nabung rutin",
        });
        for (const day of [3, 17])
          add({
            type: "transfer",
            walletId: bank,
            toWalletId: ewallet,
            amount: rp(900_000),
            fee: rp(1_000),
            occurredAt: at(d(day), "10:00"),
            note: "Top up",
          });
        add({
          type: "transfer",
          walletId: bank,
          toWalletId: cash,
          amount: rp(700_000),
          occurredAt: at(d(4), "11:00"),
          note: "Tarik tunai",
        });
        spend(bank, "Rumah", 1_800_000, at(d(5), "09:00"), "Sewa kos");
        spend(bank, "Listrik", between(180_000, 280_000), at(d(6), "19:00"), "Token listrik");
        spend(bank, "Internet & Pulsa", 325_000, at(d(7), "19:30"), "Internet rumah");
        spend(bank, "Kebutuhan Rumah", between(350_000, 600_000), at(d(8), "16:00"), "Belanja bulanan");
        spend(cash, "Bensin", between(60_000, 120_000, 5000), at(d(10), "07:15"), "Isi bensin");
        spend(cash, "Bensin", between(60_000, 120_000, 5000), at(d(22), "07:15"), "Isi bensin");
        spend(ewallet, "Hiburan", between(50_000, 180_000, 5000), at(d(15), "19:45"), "Nonton bioskop");
        if (i % 3 === 1) spend(bank, "Pakaian", between(200_000, 450_000), at(d(20), "14:00"), "Beli kemeja");
        if (i % 3 === 2) spend(bank, "Kesehatan", between(120_000, 300_000), at(d(18), "10:30"), "Periksa gigi");
        spend(bank, "Hadiah & Donasi", 100_000, at(d(24), "12:30"), "Donasi");
        for (let day = 1; day <= 28; day++) {
          if (rand() < 0.75)
            spend(
              rand() < 0.7 ? ewallet : cash,
              "Makan & Minum",
              between(18_000, 45_000),
              at(d(day), "12:20"),
              pick(["Nasi padang", "Warteg", "Ayam geprek", "Soto ayam", "Mie ayam", "Bakso"]),
            );
          if (rand() < 0.3)
            spend(
              ewallet,
              "Jajan & Kopi",
              between(15_000, 35_000),
              at(d(day), "16:10"),
              pick(["Kopi susu", "Roti bakar", "Es teh & gorengan"]),
            );
          if (rand() < 0.25)
            spend(
              ewallet,
              "Transportasi",
              between(10_000, 30_000),
              at(d(day), "08:05"),
              pick(["Ojek online", "KRL", "Parkir"]),
            );
        }
      }
      for (let i = 0; i < txns.length; i += 200) await tx.insert(schema.transactions).values(txns.slice(i, i + 200));

      // Berulang: mulai di jadwal berikutnya supaya tidak menggandakan transaksi di atas
      const recurring = (name: string, amount: number, day: number, category: string) => {
        const startDate = `${shiftMonth(month, -(MONTHS - 1))}-${pad(day)}`;
        const nextDate = firstOnOrAfter({ frequency: "monthly", interval: 1, startDate }, dayOffset(1));
        return {
          userId,
          name,
          type: "expense" as const,
          walletId: bank,
          categoryId: cat(category),
          amount: rp(amount),
          frequency: "monthly" as const,
          startDate,
          nextDate,
        };
      };
      await tx
        .insert(schema.recurringRules)
        .values([
          recurring("Musik streaming", 55_000, 9, "Langganan"),
          recurring("Cloud storage", 45_000, 14, "Langganan"),
        ]);

      const budget: [string, number][] = [
        ["Makan & Minum", 1_300_000],
        ["Transportasi", 450_000],
        ["Belanja", 900_000],
        ["Tagihan", 650_000],
        ["Hiburan", 250_000],
      ];
      // bulan depan ikut diisi supaya halaman budget tidak kosong saat ganti bulan
      await tx.insert(schema.budgets).values(
        [-1, 0, 1].flatMap((n) =>
          budget.map(([name, amount]) => ({
            userId,
            categoryId: cat(name),
            month: `${shiftMonth(month, n)}-01`,
            amount: rp(amount),
          })),
        ),
      );

      await tx.insert(schema.goals).values([
        {
          userId,
          name: "Dana darurat",
          targetAmount: rp(30_000_000),
          walletId: savings,
          targetDate: `${shiftMonth(month, 8)}-01`,
          icon: "piggy-bank",
          color: "emerald",
        },
        {
          userId,
          name: "Liburan ke Jepang",
          targetAmount: rp(18_000_000),
          savedAmount: rp(4_500_000),
          targetDate: `${shiftMonth(month, 14)}-01`,
          icon: "plane",
          color: "sky",
        },
      ]);

      const debtRows = await tx
        .insert(schema.debts)
        .values([
          {
            userId,
            direction: "receivable",
            person: "Budi (contoh)",
            amount: rp(750_000),
            startDate: dayOffset(-40),
            dueDate: dayOffset(20),
            note: "Pinjam buat servis motor",
          },
          {
            userId,
            direction: "payable",
            person: "Sari (contoh)",
            amount: rp(1_200_000),
            startDate: dayOffset(-60),
            dueDate: dayOffset(35),
            note: "Patungan laptop",
          },
        ])
        .returning({ id: schema.debts.id });
      await tx.insert(schema.debtPayments).values([
        { userId, debtId: debtRows[0].id, amount: rp(250_000), paidDate: dayOffset(-10) },
        { userId, debtId: debtRows[1].id, amount: rp(600_000), paidDate: dayOffset(-15) },
      ]);

      const assets = await tx
        .insert(schema.investmentAssets)
        .values([
          {
            userId,
            name: "Emas batangan",
            type: "emas",
            unitLabel: "gram",
            currentPrice: rp(2_450_000),
            priceUpdatedAt: now,
          },
          {
            userId,
            name: "Reksa Dana Pasar Uang (contoh)",
            type: "reksadana",
            unitLabel: "unit",
            currentPrice: rp(1_725),
            priceUpdatedAt: now,
          },
        ])
        .returning({ id: schema.investmentAssets.id });
      const buy = (assetId: string, units: number, price: number, days: number) => ({
        userId,
        assetId,
        type: "buy" as const,
        occurredAt: at(dayOffset(-days), "10:00"),
        units,
        price: rp(price),
        amount: Math.round(units * rp(price)),
      });
      await tx
        .insert(schema.investmentTxns)
        .values([
          buy(assets[0].id, 2, 2_200_000, 150),
          buy(assets[0].id, 1, 2_350_000, 60),
          buy(assets[1].id, 2000, 1_680, 120),
        ]);
      return txns.length;
    });
    console.log(
      `Akun demo "${username}" siap: ${count} transaksi contoh (${shiftMonth(month, -(MONTHS - 1))} s.d. ${today}).`,
    );
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error("Gagal:", err instanceof Error ? err.message : err);
  process.exit(1);
});
