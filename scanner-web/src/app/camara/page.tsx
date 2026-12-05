import { notFound } from 'next/navigation';
import CameraPilot from './CameraPilot';

export default function CameraPilotPage() {
    if (process.env.NEXT_PUBLIC_INGRESADOS_CAMERA_PILOT !== '1') notFound();
    return <CameraPilot />;
}
