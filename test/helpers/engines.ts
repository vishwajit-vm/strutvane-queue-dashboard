/**
 * The engines the database suites run on: SQLite (node:sqlite) and PGlite in process, plus
 * MySQL 8.4, MariaDB 11.4 and PostgreSQL 18 as throwaway servers (`db-servers.ts`). Every
 * `open()` gives a fresh, empty database; `close()` drops it.
 */
import { PGlite } from '@electric-sql/pglite'
import {
  Connection,
  connectMysqlFamily,
  mysqlDriver,
  pgDriver,
  pgliteDriver,
  sqliteDriver,
} from '@strutvane/framework/database'
import { serverDatabase, skipReason, TEST_SERVER_MYSQL_OPTIONS } from './server-database.ts'

/** An open test database. */
export interface OpenDatabase {
  readonly connection: Connection
  close(): Promise<void>
}

/** One engine under test. */
export interface Engine {
  readonly name: 'sqlite' | 'pglite' | 'postgres' | 'mysql' | 'mariadb'
  readonly skipped: string | undefined
  open(): Promise<OpenDatabase>
}

async function onServer(
  engine: 'mysql' | 'mariadb' | 'postgres',
  connect: (url: string) => Promise<Connection>,
): Promise<OpenDatabase> {
  const db = await serverDatabase(engine)
  const connection = await connect(db.url)
  return {
    connection,
    async close() {
      await connection.close()
      await db.drop()
    },
  }
}

/** Every engine, the in-process ones first. */
export const ENGINES: readonly Engine[] = [
  {
    name: 'sqlite',
    skipped: undefined,
    open: async () => {
      const connection = new Connection(sqliteDriver(':memory:'))
      return { connection, close: () => connection.close() }
    },
  },
  {
    name: 'pglite',
    skipped: undefined,
    open: async () => {
      const connection = new Connection(pgliteDriver(await PGlite.create()))
      return { connection, close: () => connection.close() }
    },
  },
  {
    name: 'postgres',
    skipped: skipReason('postgres'),
    open: () =>
      onServer('postgres', async (url) => new Connection(pgDriver({ connectionString: url }))),
  },
  {
    name: 'mysql',
    skipped: skipReason('mysql'),
    open: () =>
      onServer(
        'mysql',
        async (url) => new Connection(mysqlDriver({ uri: url, ...TEST_SERVER_MYSQL_OPTIONS })),
      ),
  },
  {
    name: 'mariadb',
    skipped: skipReason('mariadb'),
    open: () =>
      onServer(
        'mariadb',
        async (url) =>
          new Connection(await connectMysqlFamily({ uri: url, ...TEST_SERVER_MYSQL_OPTIONS })),
      ),
  },
]

/** The describe title, with the skip reason when there is one. */
export function engineTitle(engine: Engine): string {
  return engine.skipped === undefined ? engine.name : `${engine.name} (skipped: ${engine.skipped})`
}
