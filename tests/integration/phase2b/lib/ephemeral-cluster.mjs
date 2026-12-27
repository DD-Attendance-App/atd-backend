// Only the PostgreSQL 17 installation on this Windows PC is used.
// No service registration, inherited PG* settings or caller-provided targets.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import { randomBytes } from 'node:crypto'
import { spawnSync } from 'node:child_process'

const bin = 'C:/Program Files/PostgreSQL/17/bin'
const hex = n => randomBytes(n).toString('hex')
const real = p => fs.realpathSync.native(p)
const same = (a,b) => real(a).toLowerCase() === real(b).toLowerCase()
function exec(tool, args, allowStopped = false, outputFd) {
  const env = { LC_ALL:'C', LANG:'C', TZ:'UTC' }
  for (const k of ['SystemRoot','WINDIR','SystemDrive','ComSpec','TEMP','TMP','USERPROFILE','APPDATA','LOCALAPPDATA','USERNAME']) {
    if (process.env[k]) env[k] = process.env[k]
  }
  env.PATH = [bin, path.join(env.SystemRoot,'System32')].join(';')
  const r = spawnSync(path.join(bin, tool+'.exe'), args, {
    env, cwd:bin, encoding:'utf8', timeout:75000, windowsHide:true,
    stdio:outputFd === undefined ? 'pipe' : ['ignore',outputFd,outputFd],
  })
  if (r.error || (r.status !== 0 && !(allowStopped && r.status === 3))) {
    throw new Error(tool+' '+args.at(-1)+' failed ('+(r.error?.code || r.status)+'). '+String(r.stderr||'').slice(-600))
  }
  return r
}
function showStartupLog(file, root, password) {
  try {
    const info = fs.lstatSync(file)
    if (!info.isFile() || info.size > 1024*1024) return
    const tail = fs.readFileSync(file,'utf8').replaceAll(password,'[redacted]')
      .replaceAll(root,'<temp>').replaceAll(root.replaceAll('\\','/'),'<temp>')
      .replace(/postgres(?:ql)?:\/\/\S+/gi,'[redacted]')
      .replace(/(password\s*=\s*)[^\r\n]+/gi,'$1[redacted]')
      .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g,'')
      .trim().split(/\r?\n/).slice(-6).join('\n').slice(-900)
    if (tail) console.error(path.basename(file),tail)
  } catch {
    // The server may have failed before it created the log.
  }
}
export function checkBinaries() {
  if (process.platform !== 'win32') throw new Error('This local runner requires Windows and PostgreSQL 17.')
  for (const name of ['initdb','postgres','pg_ctl','pg_controldata']) {
    if (!/PostgreSQL\) 17\./.test(exec(name,['--version']).stdout)) throw new Error('Wrong binary version for '+name)
  }
}
async function freePort() {
  const s = net.createServer()
  await new Promise((ok,fail) => {
    s.once('error',fail)
    s.listen(0,'127.0.0.1',ok)
  })
  const { port } = s.address()
  await new Promise((ok,fail) => s.close(e => e ? fail(e) : ok()))
  if (port < 1024 || port === 5432) throw new Error('No private test port')
  return port
}
function checkTree(dir) {
  for (const entry of fs.readdirSync(dir)) {
    const p = path.join(dir,entry)
    const st = fs.lstatSync(p)
    if (st.isSymbolicLink() || !(st.isFile() || st.isDirectory())) throw new Error('Unexpected link or special file')
    if (st.isDirectory()) checkTree(p)
  }
}
export async function withCluster(work) {
  checkBinaries()
  const port = await freePort()
  const tmp = real(os.tmpdir())
  if (!/^[A-Za-z]:[\\/]/.test(tmp)) throw new Error('A local Windows temp directory is required')
  const root = fs.mkdtempSync(path.join(tmp,'attivro-pg17-'))
  const marker = path.join(root,'.owner')
  const pw = path.join(root,'password.tmp')
  const data = path.join(root,'pgdata')
  const pid = path.join(data,'postmaster.pid')
  const tag = hex(24)
  const user = 'audit_'+hex(6)
  const password = hex(28)
  let starting = false, serverPid, systemId
  fs.writeFileSync(marker,tag,{flag:'wx'})
  console.log('Temporary directory',root)
  function owned() {
    if (path.dirname(root)!==tmp || path.normalize(real(root)).toLowerCase()!==path.normalize(root).toLowerCase()
        || fs.lstatSync(root).isSymbolicLink() || fs.lstatSync(marker).isSymbolicLink()
        || fs.readFileSync(marker,'utf8')!==tag || fs.lstatSync(data).isSymbolicLink()) {
      throw new Error('Cannot confirm temporary cluster ownership')
    }
  }
  function identity() {
    owned()
    const text = exec('pg_controldata',['-D',data]).stdout
    const value = /^Database system identifier:\s*(\d+)/m.exec(text)?.[1]
    if (!value) throw new Error('No local PostgreSQL system identifier')
    return value
  }
  function readPid() {
    if (identity()!==systemId || fs.lstatSync(pid).isSymbolicLink()) throw new Error('Unexpected cluster identity')
    const lines = fs.readFileSync(pid,'utf8').split(/\r?\n/)
    if (!/^[1-9]\d*$/.test(lines[0]) || !same(lines[1],data) || Number(lines[3])!==port || lines[5]?.trim()!=='127.0.0.1')
      throw new Error('The new server did not own the expected address, port or data directory')
    return lines[0]
  }
  try {
    fs.mkdirSync(data)
    try {
      fs.writeFileSync(pw,password+'\n',{flag:'wx',mode:0o600})
      exec('initdb',['-D',data,'-U',user,'--auth=scram-sha-256','--encoding=UTF8','--locale=C','--pwfile='+pw])
    } finally {
      if (fs.existsSync(pw)) fs.unlinkSync(pw)
    }
    systemId = identity()
    const ctlLog = path.join(root,'pg_ctl-start.log')
    const serverLog = path.join(root,'server.log')
    console.log('Starting private PostgreSQL 17 cluster...')
    try {
      // A background process can keep Node's launcher pipes open on Windows.
      // Give pg_ctl its own file, independent of the server's -l log.
      const fd = fs.openSync(ctlLog,'wx',0o600)
      try {
        starting = true
        exec('pg_ctl',['-D',data,'-l',serverLog,'-o',
          '-h 127.0.0.1 -p '+port+' -c max_connections=20 -c shared_buffers=32MB -c timezone=UTC','-w','-t','45','start'],false,fd)
      } finally {
        fs.closeSync(fd)
      }
      serverPid = readPid()
      exec('pg_ctl',['-D',data,'status'])
    } catch (error) {
      console.error('Startup check failed:',error.code || error.message)
      showStartupLog(ctlLog,root,password)
      showStartupLog(serverLog,root,password)
      throw error
    }
    console.log('Temporary server PID, directory and address verified.')
    await work({ user,password,port,data,systemId,checkPid() {
      if (readPid()!==serverPid) throw new Error('Unexpected server process')
    } })
  } finally {
    try {
      owned()
      if (starting) {
        const status = exec('pg_ctl',['-D',data,'status'],true)
        if (status.status===0) {
          const verifiedPid = readPid()
          if (serverPid && verifiedPid!==serverPid) throw new Error('PID changed')
          exec('pg_ctl',['-D',data,'-m','fast','-w','-t','45','stop'])
        } else if (!serverPid) {
          throw new Error('Startup incomplete. Cannot confirm shutdown.')
        }
        if (exec('pg_ctl',['-D',data,'status'],true).status!==3 || fs.existsSync(pid)) throw new Error('Stop not confirmed')
        console.log('Temporary cluster stopped')
      }
      owned()
      checkTree(root)
      fs.rmSync(root,{recursive:true,maxRetries:3})
      console.log('Temporary directory removed')
    } catch (error) {
      console.error('CLEANUP INCOMPLETE. Retained',root)
      throw error
    }
  }
}
