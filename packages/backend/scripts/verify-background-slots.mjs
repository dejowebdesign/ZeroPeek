/** Read-only check of the migrated background slots (local test DB only). */
import { PrismaClient } from '@prisma/client';

const url = process.env.DATABASE_URL ?? '';
if (!/^postgresql:\/\/zeropeek@127\.0\.0\.1:5433\/zeropeek$/.test(url)) {
  console.error('Refusing to run: DATABASE_URL is not the local test database.');
  process.exit(1);
}

const prisma = new PrismaClient();
const rows = await prisma.background.findMany({ orderBy: { order: 'asc' } });
console.log('slot count:', rows.length);
for (const row of rows) {
  console.log(
    `${String(row.order).padStart(2)}  ${row.id.padEnd(34)}  ${row.filename.padEnd(44)}  replaced=${row.replaced}  v${row.version}`,
  );
}

const columns = await prisma.$queryRaw`
  SELECT column_name, data_type, is_nullable
  FROM information_schema.columns
  WHERE table_name = 'backgrounds'
  ORDER BY ordinal_position`;
console.table(columns);

await prisma.$disconnect();
