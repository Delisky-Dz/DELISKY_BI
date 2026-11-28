export const limit = 5 * 1024 * 1024;
export const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export class Invalid extends Error {}
export function validate(form) {
  const data = {};
  function field(name, max, optional=false) {
    const raw = form.get(name) ?? '';
    if (typeof raw !== 'string') throw new Invalid(name);
    const value = raw.trim();
    if (value.includes('\0') || (!optional && !value) || [...value].length > max) throw new Invalid(name);
    return data[name] = value;
  }
  function integer(name) {
    const value = field(name, 12);
    if (!/^\+?\d+$/.test(value) || Number(value)>32767) throw new Invalid(name);
    data[name] = Number(value);
  }
  field('first_name',100); field('last_name',100);
  field('residence',180); field('wilaya',120);
  const date = field('birth_date',10);
  const instant = new Date(date+'T00:00:00Z');
  if (!/^\d{4}-\d\d-\d\d$/.test(date) || date.startsWith('0000') || isNaN(instant) ||
      instant.toISOString().slice(0,10)!==date || date>new Date().toLocaleDateString('sv-SE',{timeZone:'Africa/Algiers'})) throw new Invalid('birth_date');
  const phone = field('phone',32).replace(/[\s().-]/g,'');
  if (!/^(?:0|\+213)\p{Nd}{9}$/u.test(phone)) throw new Invalid('phone');
  data.phone = phone.replace(/^0/,'+213');
  const email = field('email',254,true);
  if (email && !/^[^\s@]+@(?:localhost|[^\s@]+\.[^\s@]+)$/i.test(email)) throw new Invalid('email');
  if (!['SINGLE','MARRIED','DIVORCED','WIDOWED'].includes(field('marital_status',20))) throw new Invalid('marital_status');
  const pos = field('requested_position',32);
  if (!['DRIVER','DRIVER_SELLER','SELLER','WAREHOUSE_KEEPER','ACCOUNTING_MANAGER','SALES_MANAGER','SALES_SUPERVISOR'].includes(pos)) throw new Invalid('requested_position');
  integer('children_count'); integer('experience_years'); field('previous_companies',65536,true);
  data.has_driving_license = ['DRIVER','DRIVER_SELLER'].includes(pos);
  data.driving_license_category = ''; data.driving_experience_years = null;
  if (data.has_driving_license) {
    if (!['on','true','1'].includes(form.get('has_driving_license'))) throw new Invalid('has_driving_license');
    field('driving_license_category',50); integer('driving_experience_years');
  }
  return data;
}
export async function pdf(form) {
  const file = form.get('cv');
  if (!file || (file.name==='' && file.size===0)) return null;
  if (!file.name?.toLowerCase().endsWith('.pdf') || file.type!=='application/pdf' ||
      file.size>limit || await file.slice(0,5).text()!=='%PDF-') throw new Invalid('cv');
  return file.arrayBuffer();
}
