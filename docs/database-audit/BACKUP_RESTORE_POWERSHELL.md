# Backup and restore (Windows PowerShell)

**Never** commit dumps, connection strings, or service role keys to Git.

## Supabase plan capabilities (operator)

Check Dashboard → **Settings → Database**:

| Feature | Typical availability |
|---------|----------------------|
| Daily backups | Pro and above |
| PITR | Pro+ add-on |
| Manual backup | Dashboard / support |
| Branching | Duplicate project for rehearsal |

This audit did not inspect your billing tier — **you must confirm** which options are enabled.

## Write freeze (real)

`TENANT_MODE=false` does **not** stop writes. Before migration:

1. Announce maintenance window.
2. **Render:** scale to 0 instances **or** set maintenance flag and disable public routes at load balancer (your process).
3. **Optional:** revoke `INSERT/UPDATE/DELETE` from `service_role` is **not** recommended (breaks API) — prefer **API off** + queue drain.
4. Verify no active Render deploy jobs.
5. Record **PITR timestamp T0** or take logical dump at T0.

## Secure logical backup (PowerShell)

Install [PostgreSQL client tools](https://www.postgresql.org/download/windows/) or use Supabase **connection string** (Session pooler or direct).

```powershell
$pgDump = Get-Command pg_dump -ErrorAction SilentlyContinue
if (-not $pgDump) {
  throw "pg_dump not on PATH. Install PostgreSQL client: https://www.postgresql.org/download/windows/"
}

# Supabase -> Settings -> Database -> Direct connection (host db.<ref>.supabase.co, port 5432)
$ProjectRef = "qsirifxnkwyioyrfctxb"
$DbHost = "db.$ProjectRef.supabase.co"
$Port = "5432"
$Db = "postgres"
$User = "postgres"
$Stamp = Get-Date -Format "yyyyMMdd-HHmm"
$OutDir = "$env:USERPROFILE\Documents\attivro-backups\$Stamp"
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
if ($LASTEXITCODE -ne 0) { throw "mkdir failed" }

pg_dump -W -h $DbHost -p $Port -U $User -d $Db -Fc -f "$OutDir\attivro-full.dump"
if ($LASTEXITCODE -ne 0) { throw "full dump failed" }

pg_dump -W -h $DbHost -p $Port -U $User -d $Db --schema-only -f "$OutDir\attivro-schema.sql"
if ($LASTEXITCODE -ne 0) { throw "schema dump failed" }

pg_dump -W -h $DbHost -p $Port -U $User -d $Db --schema=public -Fc -f "$OutDir\attivro-public.dump"
if ($LASTEXITCODE -ne 0) { throw "public dump failed" }

Compress-Archive -Path $OutDir -DestinationPath "$OutDir.zip"
if ($LASTEXITCODE -ne 0) { throw "zip failed" }
if (-not (Test-Path "$OutDir.zip")) { throw "zip missing" }
Write-Host "OK $OutDir.zip"
```

## Restore rehearsal (disposable staging project only)

```powershell
pg_restore -W -h $StagingDbHost -p 5432 -U postgres -d postgres --clean --if-exists -Fc "$OutDir\attivro-full.dump"
if ($LASTEXITCODE -ne 0) { throw "pg_restore failed" }
psql -W -h $StagingDbHost -U postgres -d postgres -c "SELECT count(*) FROM public.warehouses;"
if ($LASTEXITCODE -ne 0) { throw "post-restore check failed" }
```

## Auth recovery

- Supabase Dashboard → **Authentication → Users** — export if offered on your plan.
- Full Auth schema restore requires dump including `auth` schema or Supabase support-assisted restore.
- Document **user count** at T0 from Dashboard (no export in git).

## Storage backup

```powershell
# Use Supabase CLI (install separately) — example pattern
# supabase login
# Document bucket names: app-releases, expense-proofs
# Mirror objects to local folder or second bucket via scripted list/download with service role
```

Service role key: use only in secure session; download APK + sample expense objects for inventory counts, not bulk in git.

## Rollback per batch

| Failed after | Action |
|--------------|--------|
| Batch 1a (columns only) | Drop added FK columns **only if** no data dependencies yet — prefer PITR to T0 |
| Batch 1b/1c backfill | PITR or reverse UPDATE from mapping audit |
| Batch 2 v7b | PITR — reversing NOT NULL/uniques is hard |
| Batch 3 storage | Re-apply previous policy SQL from audit JSON export |

## Staging rehearsal checklist

1. Create Supabase **branch** or new project.
2. Restore T0 dump.
3. Run batches 1a→3 in order.
4. Run `02-post-migration-validation.sql`.
5. Point staging Render at branch DB; run `POST_MIGRATION_VALIDATION.md` API smokes.