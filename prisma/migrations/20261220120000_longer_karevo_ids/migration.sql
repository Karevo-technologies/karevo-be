-- Karevo IDs grow from KV-dddd-dddd to KV-dddd-dddd-dddd (docs/DECISIONS.md, D-35).
-- Every existing ID keeps its digits and gains a fourth block of 4 random digits,
-- taken from gen_random_uuid() (a strong random source, one per row). The IDs stay
-- unique because the part each one keeps was already unique.

-- DataMigration
UPDATE "User"
SET "karevoId" = "karevoId" || '-' || lpad(((('x' || substr(gen_random_uuid()::text, 1, 7))::bit(28)::int) % 10000)::text, 4, '0')
WHERE "karevoId" ~ '^KV-[0-9]{4}-[0-9]{4}$';
