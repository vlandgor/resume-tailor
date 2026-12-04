// Salary amounts are stored per year; shown per year, month or hour.
export const PERIODS = { yearly: 'per year', monthly: 'per month', hourly: 'per hour' };
const PER_YEAR = { yearly: 1, monthly: 12, hourly: 2080 }; // 40 h × 52 weeks

export const toYearly = (amount, period = 'yearly') => (Number(amount) || 0) * (PER_YEAR[period] || 1);
export const fromYearly = (yearly, period = 'yearly') => (Number(yearly) || 0) / (PER_YEAR[period] || 1);

export function formatMoney(yearly, currency = '', period = 'yearly') {
  const v = fromYearly(yearly, period);
  if (!v) return '';
  const n = v.toLocaleString('en-US', { maximumFractionDigits: period === 'hourly' ? 2 : 0 });
  return `${n} ${currency || ''}`.trim() + ` ${PERIODS[period] || ''}`.trimEnd();
}

// Rounded for display in inputs: whole numbers per year/month, cents per hour.
export const inputValue = (yearly, period) => {
  const v = fromYearly(yearly, period);
  return v ? String(period === 'hourly' ? Math.round(v * 100) / 100 : Math.round(v)) : '';
};
