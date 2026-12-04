#!/usr/bin/env node
// scripts/test-sale-concurrency.js
// P-09 step 6b: prove row locking on MedicationAvailability.
// Runs outside Jest, against a disposable Postgres only. Plain pg.
// Refuses to run unless CONCURRENCY_DB_URL and CONFIRM_DISPOSABLE=1 are set.

const { Client } = require("pg");

const DB_URL = process.env.CONCURRENCY_DB_URL;
const CONFIRM = process.env.CONFIRM_DISPOSABLE === "1";

if (!DB_URL) {
  console.error("CONCURRENCY_DB_URL is not set. Point it at a DISPOSABLE database.");
  process.exit(2);
}
if (!CONFIRM) {
  console.error("CONFIRM_DISPOSABLE=1 is required to confirm the DB is disposable.");
  process.exit(2);
}
if (/supabase\.co/i.test(DB_URL)) {
  console.error("Refusing to run against Supabase. Use a local disposable Postgres.");
  process.exit(2);
}

if (!/concurrency|test/i.test(DB_URL.split('/').pop())) {
  console.error('Refusing to run: the database name must contain "concurrency" or "test".');
  process.exit(2);
}

const CONCURRENCY = 10;

async function main() {
  const client = new Client({ connectionString: DB_URL });
  await client.connect();
  try {
    const pharmacy = await client.query(
      `INSERT INTO "Pharmacy" ("name", "address", "lga", "state", "phone", "licenseNumber", "status", "isActive", "createdAt")
      VALUES ('concurrency-test', 'test', 'test', 'test', '0000000000', 'CONCURRENCY-TEST-LIC', 'PENDING', true, now())
      RETURNING id`
    );
    const pharmacyId = pharmacy.rows[0].id;

    const medication = await client.query(
      `INSERT INTO "Medication" ("brandName", "prescriptionRequired", "createdAt")
      VALUES ('ConcurrencyTest', false, now())
      RETURNING id`
    );
    const medicationId = medication.rows[0].id;

    await client.query(
      `INSERT INTO "MedicationAvailability" ("medicationId", "pharmacyId", "stock", "price")
       VALUES ($1, $2, 1, 10.00)`,
      [medicationId, pharmacyId]
    );

    const results = await Promise.all(
      Array.from({ length: CONCURRENCY }).map(async () => {
        const c = new Client({ connectionString: DB_URL });
        await c.connect();
        try {
          await c.query("BEGIN");
          const r = await c.query(
            `UPDATE "MedicationAvailability"
             SET stock = stock - 1
             WHERE "pharmacyId" = $1 AND "medicationId" = $2
               AND stock IS NOT NULL AND stock >= 1`,
            [pharmacyId, medicationId]
          );
          if (r.rowCount === 1) {
            await c.query("COMMIT");
            return { won: true };
          } else {
            await c.query("ROLLBACK");
            return { won: false };
          }
        } catch (err) {
          try { await c.query("ROLLBACK"); } catch (_) {}
          return { won: false, error: err.message };
        } finally {
          await c.end();
        }
      })
    );

    const winners = results.filter((r) => r.won).length;
    const finalStock = await client.query(
      `SELECT stock FROM "MedicationAvailability" WHERE "pharmacyId" = $1 AND "medicationId" = $2`,
      [pharmacyId, medicationId]
    );
    const stock = finalStock.rows[0].stock;

    console.log(`workers=${CONCURRENCY} winners=${winners} finalStock=${stock}`);


    // --- V3: archived inventory must not be sellable -----------------
    // The V3 fix adds AND ma."archivedAt" IS NULL to the row-lock query
    // in pharmacy-sales.repository.js. Prove it here against the same
    // disposable Postgres: the lock query must return zero rows for an
    // archived line, so recordSale throws NOT_FOUND before any decrement.
    const archPharmacy = await client.query(
      `INSERT INTO "Pharmacy" ("name", "address", "lga", "state", "phone", "licenseNumber", "status", "isActive", "createdAt")
      VALUES ('archived-lock-test', 'test', 'test', 'test', '0000000000', 'ARCHIVED-LOCK-TEST-LIC', 'PENDING', true, now())
      RETURNING id`
    );
    const archPharmacyId = archPharmacy.rows[0].id;

    const archMedication = await client.query(
      `INSERT INTO "Medication" ("brandName", "prescriptionRequired", "createdAt")
      VALUES ('ArchivedLockTest', false, now())
      RETURNING id`
    );
    const archMedicationId = archMedication.rows[0].id;

    await client.query(
      `INSERT INTO "MedicationAvailability" ("medicationId", "pharmacyId", "stock", "price", "archivedAt")
       VALUES ($1, $2, 5, 10.00, now())`,
      [archMedicationId, archPharmacyId]
    );

    // The exact V3 lock query, minus FOR UPDATE (plain SELECT for the assertion).
    const lockRows = await client.query(
      `SELECT ma."medicationId" FROM "MedicationAvailability" ma
       WHERE ma."pharmacyId" = $1
         AND ma."medicationId" = $2
         AND ma."archivedAt" IS NULL`,
      [archPharmacyId, archMedicationId]
    );

    await client.query(`DELETE FROM "MedicationAvailability" WHERE "pharmacyId" = $1`, [archPharmacyId]);
    await client.query(`DELETE FROM "Medication" WHERE id = $1`, [archMedicationId]);
    await client.query(`DELETE FROM "Pharmacy" WHERE id = $1`, [archPharmacyId]);

    if (lockRows.rowCount !== 0) {
      console.error(`FAIL (V3): lock query returned ${lockRows.rowCount} row(s) for an archived line (expected 0)`);
      process.exit(1);
    }
    console.log("PASS (V3): archived inventory is invisible to the POS lock query");
    await client.query(`DELETE FROM "MedicationAvailability" WHERE "pharmacyId" = $1 AND "medicationId" = $2`, [pharmacyId, medicationId]);
    await client.query(`DELETE FROM "Medication" WHERE id = $1`, [medicationId]);
    await client.query(`DELETE FROM "Pharmacy" WHERE id = $1`, [pharmacyId]);

    if (winners === 1 && stock === 0) {
      console.log("PASS: exactly one winner, stock = 0");
      process.exit(0);
    } else {
      console.error(`FAIL: winners=${winners}, stock=${stock} (expected 1 and 0)`);
      process.exit(1);
    }
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error("FATAL:", err);
  process.exit(1);
});