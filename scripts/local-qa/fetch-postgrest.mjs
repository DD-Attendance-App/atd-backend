#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { QA_DIR } from './pg-cluster.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const VERSION = 'v12.2.3'
const URL = `https://github.com/PostgREST/postgrest/releases/download/${VERSION}/postgrest-${VERSION}-windows-x64.zip`
const binDir = path.join(QA_DIR, 'bin')
const exe = path.join(binDir, 'postgrest.exe')

export function ensurePostgrest() {
  if (fs.existsSync(exe)) return exe
  fs.mkdirSync(binDir, { recursive: true })
  const zip = path.join(binDir, 'postgrest.zip')
  console.log('Downloading PostgREST', VERSION, '…')
  const dl = spawnSync('powershell', [
    '-NoProfile', '-Command',
    `Invoke-WebRequest -Uri '${URL}' -OutFile '${zip}'`,
  ], { stdio: 'inherit' })
  if (dl.status !== 0) throw new Error('PostgREST download failed')
  spawnSync('powershell', [
    '-NoProfile', '-Command',
    `Expand-Archive -Path '${zip}' -DestinationPath '${binDir}' -Force`,
  ], { stdio: 'inherit' })
  fs.unlinkSync(zip)
  if (!fs.existsSync(exe)) {
    const hits = []
    const walk = dir => {
      for (const name of fs.readdirSync(dir)) {
        const p = path.join(dir, name)
        if (fs.statSync(p).isDirectory()) walk(p)
        else if (name === 'postgrest.exe') hits.push(p)
      }
    }
    walk(binDir)
    if (hits[0]) fs.renameSync(hits[0], exe)
  }
  if (!fs.existsSync(exe)) throw new Error('postgrest.exe not found after extract')
  return exe
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  console.log(ensurePostgrest())
}