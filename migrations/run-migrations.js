import oracledb from "oracledb";
import { config } from "../src/config/env.js";

const dryRun = process.argv.includes("--dry-run");

// ordered additive migrations executed by this runner
const MIGRATIONS = [
  {
    name: "20270101_add_last_reaction_seen_at",
    table: "CHAT_MEMBER",
    column: "LAST_REACTION_SEEN_AT",
    sql: "ALTER TABLE CHAT_MEMBER ADD (LAST_REACTION_SEEN_AT TIMESTAMP NULL)",
  },
];

async function columnExists(connection, table, column) {
  const result = await connection.execute(
    `SELECT COUNT(*) AS CNT
     FROM USER_TAB_COLUMNS
     WHERE TABLE_NAME = :tableName AND COLUMN_NAME = :columnName`,
    { tableName: table, columnName: column },
    { outFormat: oracledb.OUT_FORMAT_OBJECT },
  );
  return Number(result.rows?.[0]?.CNT ?? 0) > 0;
}

async function readColumnInfo(connection, table, column) {
  const result = await connection.execute(
    `SELECT COLUMN_NAME, DATA_TYPE, NULLABLE
     FROM USER_TAB_COLUMNS
     WHERE TABLE_NAME = :tableName AND COLUMN_NAME = :columnName`,
    { tableName: table, columnName: column },
    { outFormat: oracledb.OUT_FORMAT_OBJECT },
  );
  return result.rows?.[0] || null;
}

async function main() {
  if (!config.DB_USER || !config.DB_PASSWORD || !config.DB_CONNECT_STRING) {
    throw new Error(
      "Missing DB_USER, DB_PASSWORD, or DB_CONNECT_STRING in environment.",
    );
  }

  let connection;
  try {
    console.log(
      dryRun
        ? "[DRY RUN] Checking migrations without modifying the database."
        : "Running migrations...",
    );
    connection = await oracledb.getConnection({
      user: config.DB_USER,
      password: config.DB_PASSWORD,
      connectString: config.DB_CONNECT_STRING,
    });

    for (const migration of MIGRATIONS) {
      const exists = await columnExists(
        connection,
        migration.table,
        migration.column,
      );
      if (exists) {
        console.log(
          `[SKIP] ${migration.name}: ${migration.table}.${migration.column} already exists`,
        );
        continue;
      }
      if (dryRun) {
        console.log(`[WOULD APPLY] ${migration.name}: ${migration.sql}`);
        continue;
      }
      await connection.execute(migration.sql, {}, { autoCommit: true });
      console.log(`[APPLIED] ${migration.name}: ${migration.sql}`);
    }

    if (!dryRun) {
      for (const migration of MIGRATIONS) {
        const info = await readColumnInfo(
          connection,
          migration.table,
          migration.column,
        );
        if (!info) {
          throw new Error(
            `Verification failed: ${migration.table}.${migration.column} not found after migration.`,
          );
        }
        console.log(
          `[VERIFIED] ${info.COLUMN_NAME} DATA_TYPE=${info.DATA_TYPE} NULLABLE=${info.NULLABLE}`,
        );
      }
    }
  } finally {
    if (connection) {
      await connection.close();
    }
  }
}

main()
  .then(() => {
    process.exit(0);
  })
  .catch((error) => {
    console.error("Migration failed:", error.message);
    process.exit(1);
  });
