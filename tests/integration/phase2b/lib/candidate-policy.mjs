import assert from 'node:assert/strict'

// The list is deliberately fixed. Never grant extra rights based on a test result.
export const companyRoles = ['owner','admin','manager','viewer','employee','hr_manager']
export const reviewRoles = ['owner','admin','manager']

export function comparePolicy(effectiveAdminRole, can) {
  const drift=[]
  for (const role of ['admin','manager','viewer']) {
    for (const company_role of companyRoles) {
      const effective=effectiveAdminRole({role,company_role,is_super_admin:false})
      let actual
      try { actual=can(effective,'requests:review') } catch { actual='error' }
      const expected=reviewRoles.includes(company_role)
      if (actual!==expected) drift.push(role+'/'+company_role+' backend='+actual+' SQL='+expected)
    }
  }
  for(const [role,flag] of [['super_admin',false],['viewer',true]]){
    const effective=effectiveAdminRole({role,company_role:'viewer',is_super_admin:flag})
    if(effective!=='super_admin' || !can(effective,'requests:review')) drift.push('platform role '+role)
  }
  assert.equal(drift.length,0,'Review permission mismatch: '+drift.join(', '))
}

export async function checkPolicy() {
  // Import the two project helpers only after the disposable server is gone.
  const read=async path=>{
    try { return await import(path) }
    catch (err) {
      if (!['ERR_MODULE_NOT_FOUND','ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX','ERR_UNKNOWN_FILE_EXTENSION'].includes(err.code)) throw err
      // Some backend helpers reference a .js path resolving to a local .ts file.
      // Use an existing development dependency only. Do not install anything.
      const {tsImport}=await import('tsx/esm/api')
      return tsImport(path,import.meta.url)
    }
  }
  const {effectiveAdminRole}=await read('../../../../src/lib/effective-admin-role.ts')
  const {can}=await read('../../../../src/lib/permissions.ts')
  comparePolicy(effectiveAdminRole,can)
}
