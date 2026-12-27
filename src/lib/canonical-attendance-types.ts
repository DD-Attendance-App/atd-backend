/** Canonical attendance types seeded for every new company (never overwrite). */
export const CANONICAL_ATTENDANCE_TYPES = [
  { code: 'P', label: 'Present', color: '#00A651', text_color: '#FFFFFF', calc_type: 'present', fixed_amount: 0, multiplier: 1, sort_order: 1, is_system: true },
  { code: 'A', label: 'Absent', color: '#EF4444', text_color: '#FFFFFF', calc_type: 'absent', fixed_amount: 0, multiplier: 1, sort_order: 2, is_system: true },
  { code: 'H', label: 'Half Day', color: '#F59E0B', text_color: '#FFFFFF', calc_type: 'half', fixed_amount: 0, multiplier: 0.5, sort_order: 3, is_system: true },
  { code: 'L', label: 'Leave', color: '#EC4899', text_color: '#FFFFFF', calc_type: 'absent', fixed_amount: 0, multiplier: 1, sort_order: 4, is_system: true },
  { code: 'OT', label: 'Overtime', color: '#F97316', text_color: '#FFFFFF', calc_type: 'ot_fixed', fixed_amount: 300, multiplier: 1, sort_order: 5, is_system: true },
  { code: '2OT', label: 'Double OT', color: '#8B5CF6', text_color: '#FFFFFF', calc_type: 'ot_fixed', fixed_amount: 600, multiplier: 1, sort_order: 6, is_system: false },
  { code: '2P', label: 'Double Present', color: '#3B82F6', text_color: '#FFFFFF', calc_type: 'per_day_multiply', fixed_amount: 0, multiplier: 2, sort_order: 8, is_system: false },
  { code: 'HD', label: 'Holiday', color: '#9CA3AF', text_color: '#111827', calc_type: 'no_effect', fixed_amount: 0, multiplier: 1, sort_order: 9, is_system: true },
  { code: 'WO', label: 'Week Off', color: '#E5E7EB', text_color: '#374151', calc_type: 'no_effect', fixed_amount: 0, multiplier: 1, sort_order: 10, is_system: true },
] as const

export const DEFAULT_WEEKLY_OFF_WEEKDAY = 0 // Sunday
export const DEFAULT_SALARY_WORKING_DAYS = 26
