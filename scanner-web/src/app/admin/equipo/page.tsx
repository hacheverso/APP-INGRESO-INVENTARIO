import { notFound } from 'next/navigation';
import { ownerSession } from '@/lib/staff-pin';
import AdminEquipo from './AdminEquipo';

export const dynamic = 'force-dynamic';
export default async function AdminEquipoPage() {
    if (!(await ownerSession())) notFound();
    return <AdminEquipo />;
}
