# Staging test results (P0 security)

**Verdict:** PASS  
**Generated:** 2026-12-18T07:58:22.023Z  
**Timeout:** 90000ms  

| Step | Result |
|------|--------|
| pre_unsafe_authenticated_all | {"step":"pre_unsafe_authenticated_all","count":10,"expected":10} |
| after_apply_unsafe_authenticated_all | {"step":"after_apply_unsafe_authenticated_all","count":0} |
| after_apply_deny_policies | {"step":"after_apply_deny_policies","count":20} |
| after_apply_no_recursive_user_profile_policies | {"step":"after_apply_no_recursive_user_profile_policies","ok":true} |
| after_apply_authenticated_table_select_revoked | {"step":"after_apply_authenticated_table_select_revoked","ok":true} |
| after_apply_authenticated_is_admin_execute_revoked | {"step":"after_apply_authenticated_is_admin_execute_revoked","ok":true} |
| after_apply_postgrest_authenticated_warehouses_denied | {"step":"after_apply_postgrest_authenticated_warehouses_denied","ok":true,"error":"permission denied for table warehouses"} |
| after_apply_postgrest_service_role_warehouses_ok | {"step":"after_apply_postgrest_service_role_warehouses_ok","ok":true} |
| after_apply_trigger_blocks_authenticated_jwt | {"step":"after_apply_trigger_blocks_authenticated_jwt","ok":true} |
| after_apply_trigger_allows_service_role_jwt | {"step":"after_apply_trigger_allows_service_role_jwt","ok":true} |
| after_apply_authenticated_insert_denied | {"step":"after_apply_authenticated_insert_denied","ok":true,"error":"permission denied for table warehouses"} |
| after_apply_service_role_crud_ok | {"step":"after_apply_service_role_crud_ok","ok":true} |
| rollback_restores_unsafe_policies | {"step":"rollback_restores_unsafe_policies","ok":true,"count":10} |
| rollback_restores_table_grants | {"step":"rollback_restores_table_grants","ok":true} |
| reapply_unsafe_authenticated_all | {"step":"reapply_unsafe_authenticated_all","count":0} |
| reapply_deny_policies | {"step":"reapply_deny_policies","count":20} |
| reapply_no_recursive_user_profile_policies | {"step":"reapply_no_recursive_user_profile_policies","ok":true} |
| reapply_authenticated_table_select_revoked | {"step":"reapply_authenticated_table_select_revoked","ok":true} |
| reapply_authenticated_is_admin_execute_revoked | {"step":"reapply_authenticated_is_admin_execute_revoked","ok":true} |
| reapply_postgrest_authenticated_warehouses_denied | {"step":"reapply_postgrest_authenticated_warehouses_denied","ok":true,"error":"permission denied for table warehouses"} |
| reapply_postgrest_service_role_warehouses_ok | {"step":"reapply_postgrest_service_role_warehouses_ok","ok":true} |
| reapply_idempotent_registry | {"step":"reapply_idempotent_registry","ok":true} |
