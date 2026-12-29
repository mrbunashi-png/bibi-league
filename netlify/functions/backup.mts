import { runAutoBackup } from '../lib/backup.mts';

/* نسخة احتياطية تلقائية يوميًا، نحتفظ بآخر 10. إذا فشلت تنكتب الحالة وتظهر للأدمن كتنبيه أحمر */
export default async () => {
  if (process.env.BIBI_STAGING === '1') return;
  await runAutoBackup(10);
};

export const config = { schedule: '0 2 * * *' };
