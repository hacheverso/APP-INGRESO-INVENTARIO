import { notFound } from 'next/navigation';
import { staffEnabled, staffSession } from '@/lib/staff-pin';
import Equipo from './Equipo';
export const dynamic = 'force-dynamic';
export default async function EquipoPage() {
    if (!staffEnabled()) notFound();
    const session = await staffSession();
    return <Equipo initialName={session?.staff.name ?? ''} />;
}
