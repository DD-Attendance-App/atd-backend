import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { backendRoot } from './paths.mjs'

const expected = {
  hardening: ['docs/phase2b/local-candidate/01-legacy-v7b.sql', 'b64e077e39a096e54d76cc2807c10d47f46e889b25b5c52f5a70cfd709f9e9c5'],
  trigger: ['docs/phase2b/local-candidate/02-qualified-child.sql', '329a5e3e6cebf8593f5a790915e70137986497c3e4d9b0d03071f8951328ba1d'],
  register: ['docs/phase2b/local-candidate/03-attendance.sql', 'f894a56001d22b1a0f8cd8307ffb10f0accb046b76820499e230096896df92eb'],
  request: ['docs/phase2b/local-candidate/04-decisions.sql', '367fefc5c08742bb91e742738e3e63a8c20ff1532346bd997652535218b00fbe'],
}

export function candidateInputs(root=backendRoot) {
  const inputs = {}
  for (const [key,[file,hash]] of Object.entries(expected)) {
    const body=readFileSync(join(root,file),'utf8').replace(/\r\n/g,'\n')
    if(createHash('sha256').update(body).digest('hex')!==hash) throw new Error('Candidate SQL changed: '+file)
    inputs[key]=body
  }
  return inputs
}
