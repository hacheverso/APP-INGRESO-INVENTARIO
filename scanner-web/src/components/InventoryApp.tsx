"use client";

import React, { useState, useEffect, useRef } from 'react';
import { BarChart3, Target, Warehouse, Printer, Trash2, Download, AlertTriangle, CheckCircle, ScanLine, Settings2, PackageCheck, Eraser, Database, UploadCloud, Image as ImageIcon, PlusCircle, X, DollarSign, Calculator, Layers, ChevronDown, ChevronRight, Hash, AlignLeft, Tags, History, FolderOpen, Lock, Unlock, ArrowLeft, Box, Volume2, VolumeX, Save, ArrowUpRight, ArrowDownRight, FileDown, CloudLightning, Search, LogOut, RefreshCw, Link2, Pencil, Check, ExternalLink, ClipboardPaste } from 'lucide-react';
import * as XLSX from 'xlsx';
import Papa from 'papaparse';
import { v4 as uuidv4 } from 'uuid';
import JsBarcode from 'jsbarcode';
import ProductNameField from './ProductNameField';

type ScanMode = 'UPC_SERIAL' | 'MASSIVE';
type Currency = 'COP' | 'USD';
export type AppView = 'SCANNER' | 'HISTORY' | 'PRODUCTS' | 'STATS' | 'CRUCE' | 'INVENTARIO'; // Vistas con URL propia

interface HistorySession {
    id: string; // Timestamp
    fecha: string;
    lote: string;
    proveedor: string;
    totalRecords: number;
    totalUnidades: number;
    costoTotalCOP: number;
    monedaBase: Currency;
    holdedInvoiceId?: string | null;
    holdedInvoiceNum?: string | null;
    records: InventoryRecord[];
}

interface Product {
    UPC: string;
    NOMBRE: string;
    SKU: string;
    IMAGEN: string;
    LastCost?: number; // Historial del último costo registrado para calcular fluctuación
    LastCostAt?: string | null; // Fecha del último ingreso con costo
    // Extended fields from Google Sheets (live data)
    STOCK?: number;
    PRECIO?: number;
    COSTO?: number;
    MARGEN?: string;
    CATEGORIA?: string;
    COSTO_TOTAL?: number;
    DIAS_SIN_VENDER?: number;
    _source?: 'sheets';
}

interface InventoryRecord {
    FechaHora: string;
    Lote: string;
    Proveedor: string;
    Tipo: string;
    UPC: string;
    Nombre: string;
    SKU: string;
    Serial: string;
    Cantidad: number;
    Nota: string;
    ID: string;
    // Finanzas nuevas
    Moneda: Currency;
    CostoUnitario: number;
    TasaCambio: number;
    CostoTotalCOP: number;
    Imagen?: string;
}

interface ProductGroup {
    UPC: string;
    Nombre: string;
    SKU: string;
    Records: InventoryRecord[];
    TotalUnidades: number;
    CostoAcumuladoCOP: number;
    Imagen: string;
    IsExpanded: boolean;
}

interface Toast {
    type: 'success' | 'error' | 'info';
    message: string;
    id: number;
}

export default function InventoryScannerApp({ initialView = 'SCANNER' }: { initialView?: AppView }) {
    const [records, setRecords] = useState<InventoryRecord[]>([]);
    const [mode, setMode] = useState<ScanMode>('UPC_SERIAL');
    const [view, setView] = useState<AppView>(initialView);
    const [currentUser, setCurrentUser] = useState<{ id: string; email: string; name?: string } | null>(null);

    // Cada vista tiene URL propia: al navegar se actualiza la ruta y al recargar se conserva la vista
    const VIEW_PATHS: Record<AppView, string> = { SCANNER: '/', HISTORY: '/historial', PRODUCTS: '/productos', STATS: '/estadisticas', CRUCE: '/cruce', INVENTARIO: '/inventario' };
    // Traer las sesiones frescas del servidor (clave para trabajar desde varios dispositivos)
    const refreshSessions = async (): Promise<HistorySession[] | null> => {
        try {
            const res = await fetch('/api/sessions');
            const data = await res.json();
            if (data.success && Array.isArray(data.data)) {
                setSavedSessions(data.data);
                return data.data as HistorySession[];
            }
            return null;
        } catch {
            return null;
        }
    };

    const navigateTo = (v: AppView) => {
        setView(v);
        // Al entrar al historial o estadísticas, refrescar en segundo plano lo guardado
        // desde otros dispositivos (la lista solo se cargaba al abrir la app)
        if (v === 'HISTORY' || v === 'STATS') refreshSessions();
        if (v === 'CRUCE') setMetaTotalInput(metaTotal !== null ? String(metaTotal) : '');
        // Inventario: solo consultar Holded si no hay datos o si tienen más de 5 minutos (ahorra llamadas a la API)
        if (v === 'INVENTARIO' && (invRows === null || !invFetchedAt || Date.now() - new Date(invFetchedAt).getTime() > 5 * 60 * 1000)) cargarInventario();
        if (typeof window !== 'undefined' && window.location.pathname !== VIEW_PATHS[v]) {
            window.history.pushState({ view: v }, '', VIEW_PATHS[v]);
        }
    };
    useEffect(() => {
        const onPop = () => {
            const p = window.location.pathname;
            const match = (Object.entries(VIEW_PATHS).find(([, path]) => path === p)?.[0] || 'SCANNER') as AppView;
            setView(match);
        };
        window.addEventListener('popstate', onPop);
        return () => window.removeEventListener('popstate', onPop);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // Finanzas Globales de Sesión
    const [currency, setCurrency] = useState<Currency>('USD');
    const [exchangeRate, setExchangeRate] = useState<string>("4000"); // TRM base

    // History and Navigation State
    const [savedSessions, setSavedSessions] = useState<HistorySession[]>([]);
    const [editingSessionId, setEditingSessionId] = useState<string | null>(null);

    // Product Database State
    const [productDB, setProductDB] = useState<Record<string, Product>>({});
    const productNames = React.useMemo(() => Object.values(productDB).map(p => p.NOMBRE).filter(name => typeof name === 'string' && name.trim()), [productDB]);
    const [matchedProduct, setMatchedProduct] = useState<Product | null>(null);
    const [showNewProductModal, setShowNewProductModal] = useState(false);
    const [newProductForm, setNewProductForm] = useState({ UPC: '', NOMBRE: '', SKU: '', IMAGEN: '', CATEGORIA: '' });
    type Condicion = 'N' | 'O' | 'U'; // Nuevo · Open Box · Usado → sufijo del SKU
    const [newProductCondicion, setNewProductCondicion] = useState<Condicion>('N');
    const [productSearchTerm, setProductSearchTerm] = useState("");
    const [unknownUpc, setUnknownUpc] = useState<string | null>(null); // Product-not-found prompt

    // Meta del ingreso (cruce de mercancía): total esperado y/o lista UPC → cantidad.
    // Solo informa, nunca restringe.
    const [metaTotal, setMetaTotal] = useState<number | null>(null);
    const [metaItems, setMetaItems] = useState<Record<string, number>>({});
    const [showMetaModal, setShowMetaModal] = useState(false);
    const [metaTotalInput, setMetaTotalInput] = useState('');
    const [metaText, setMetaText] = useState('');

    // Inventario activo según Holded + costo ponderado por lotes
    interface InvRow {
        holdedId: string; upc: string; nombre: string; sku: string; imagen: string; categoria: string;
        stock: number; precio: number; costoUsd: number | null; costoCop: number | null; cubiertas: number;
        usdParcial?: boolean; copParcial?: boolean; unidadesSinCosto?: number; unidadesSinTrm?: number;
        lotes: { lote: string; fecha: string; tomadas: number; costoUsd: number; trm: number; seriales?: string[]; sessionId?: string | null }[];
        vendidosDesdeLlegada?: number; ventasDesdeLlegada?: number; vendidos90d?: number;
        vinculados?: { upc: string; nombre: string }[];
        ultimoLote: { lote: string; fecha: string; costoUsd: number } | null;
        ultimaVenta?: string | null;   // última factura/ticket de venta en Holded
        ultimaLlegada?: string | null; // último lote ingresado por la app
    }
    const [invRows, setInvRows] = useState<InvRow[] | null>(null);
    const [invLoading, setInvLoading] = useState(false);
    const [invError, setInvError] = useState<string | null>(null);
    const [invFetchedAt, setInvFetchedAt] = useState<string | null>(null);
    const [invSearch, setInvSearch] = useState('');
    const [invCategoria, setInvCategoria] = useState('');
    const [invPorCategoria, setInvPorCategoria] = useState(false); // false = más unidades arriba (defecto)
    const [invLotesAbiertos, setInvLotesAbiertos] = useState<Record<string, boolean>>({}); // desglose de lotes por fila (oculto por defecto)
    const [invSavingId, setInvSavingId] = useState<string | null>(null);
    const [invEditHoldedId, setInvEditHoldedId] = useState<string | null>(null); // producto de Holded que se está editando desde Inventario
    const [invVentasInfo, setInvVentasInfo] = useState<{ modo: string; documentos: number; borrados: number; errores: number; totalDocs: number; detallesPedidos?: number; pendientes?: number; conLineas?: number; detalle?: string[]; desde?: string } | null>(null);

    const cargarInventario = async (forzar = false, reconstruirVentas = false) => {
        if (invLoading) return; // evitar llamadas duplicadas a Holded
        setInvLoading(true);
        setInvError(null);
        try {
            const qs = [forzar ? 'force=1' : '', reconstruirVentas ? 'rebuild=1' : ''].filter(Boolean).join('&');
            const res = await fetch('/api/holded/inventory' + (qs ? `?${qs}` : ''));
            const data = await res.json();
            if (data.success) {
                setInvRows(data.data);
                setInvFetchedAt(data.fetchedAt || new Date().toISOString());
                setInvVentasInfo(data.ventas || null);
                if (reconstruirVentas) showToast(`Ventas reconstruidas desde Holded: ${data.ventas?.documentos ?? 0} documentos.`, 'success');
                else if (data.ventas?.borrados > 0) showToast(`Ventas actualizadas: ${data.ventas.borrados} factura(s) borrada(s) en Holded ya no cuentan.`, 'info');
            } else {
                setInvError(data.error || 'No se pudo consultar Holded');
            }
        } catch {
            setInvError('Error de conexión al consultar el inventario');
        } finally {
            setInvLoading(false);
        }
    };

    // Reabrir desde Inventario el ingreso (lote) que alimenta un producto, p. ej. para corregir un lote sin TRM o sin costo
    const reabrirLoteDesdeInventario = async (lote: InvRow['lotes'][number]) => {
        if (!lote.sessionId) { showToast(`No encuentro el ingreso del lote ${lote.lote}.`, 'error'); return; }
        let sesion = savedSessions.find(s => s.id === lote.sessionId);
        if (!sesion) {
            const fresh = await refreshSessions();
            sesion = fresh?.find(s => s.id === lote.sessionId);
        }
        if (!sesion) { showToast(`El ingreso ${lote.lote} ya no existe en el historial.`, 'error'); return; }
        setInvFetchedAt(null); // al volver a Inventario se recalcula con el ingreso corregido
        await loadSessionForEditing(sesion);
    };

    // Editar nombre / categoría / imagen de un producto desde Inventario (mismo modal de Productos; actualiza Holded y la BD;
    // el Excel se refresca solo con el Apps Script)
    const editarProductoDesdeInventario = (row: InvRow) => {
        const prod = row.upc ? productDB[row.upc] : undefined;
        const upc = prod?.UPC || row.upc;
        if (!upc) { showToast('Este producto de Holded no tiene código de barras; agrégale uno en Holded para poder editarlo aquí.', 'error'); return; }
        const sku = prod?.SKU || row.sku || '';
        setNewProductCondicion(sku.endsWith('-U') ? 'U' : sku.endsWith('-O') ? 'O' : 'N');
        setNewProductForm({ UPC: upc, NOMBRE: prod?.NOMBRE || row.nombre, SKU: sku, IMAGEN: prod?.IMAGEN || row.imagen || '', CATEGORIA: prod?.CATEGORIA || row.categoria || '' });
        setInvEditHoldedId(row.holdedId);
        setPhotoInfo(null); setShowNewProductModal(true);
    };

    // Enviar a Holded el costo ponderado en COP de los productos con costo conocido (solo los que cambiaron)
    const [invEnviandoCostos, setInvEnviandoCostos] = useState(false);
    const enviarCostosAHolded = async () => {
        const items = (invRows || []).filter(r => r.costoCop !== null && r.costoCop > 0).map(r => ({ holdedId: r.holdedId, upc: r.upc, costoCop: r.costoCop as number }));
        if (items.length === 0) { showToast('No hay productos con costo ponderado en COP para enviar.', 'info'); return; }
        if (!confirm(`Se enviará a Holded el costo ponderado en pesos de hasta ${items.length} productos (solo los que cambiaron desde el último envío).\n\nEsto escribe en la pestaña de costo del producto en Holded. ¿Continuar?`)) return;
        setInvEnviandoCostos(true);
        try {
            const res = await fetch('/api/holded/costs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ items }) });
            const data = await res.json();
            if (!data.success) { showToast(`No se pudieron enviar los costos: ${data.error}`, 'error'); return; }
            const err = (data.errores || []).length;
            showToast(`Costos en Holded: ${data.enviados} actualizados · ${data.sinCambios} sin cambios${err ? ` · ${err} con error` : ''}.`, err ? 'error' : 'success');
        } catch {
            showToast('Error de conexión al enviar los costos.', 'error');
        } finally {
            setInvEnviandoCostos(false);
        }
    };

    // Precio con puntos de miles (1.501.000): se muestra formateado y se guarda como número
    const formatearMiles = (v: string | number) => {
        const digitos = String(v ?? '').replace(/\D/g, '');
        return digitos ? Number(digitos).toLocaleString('es-CO') : '';
    };
    const guardarPrecio = async (row: InvRow, valor: string) => {
        const precio = parseFloat(String(valor).replace(/\D/g, ''));
        if (!isFinite(precio) || precio < 0) { showToast('Precio inválido.', 'error'); return; }
        if (precio === row.precio) return;
        setInvSavingId(row.holdedId);
        try {
            const res = await fetch('/api/holded/price', {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ holdedId: row.holdedId, price: precio })
            });
            const data = await res.json();
            if (data.success) {
                setInvRows(prev => prev ? prev.map(r => r.holdedId === row.holdedId ? { ...r, precio } : r) : prev);
                showToast(`Precio de "${row.nombre}" actualizado en Holded: ${formatMoney(precio, 'COP')}`, 'success');
            } else {
                showToast(`No se pudo actualizar el precio en Holded: ${data.error}`, 'error');
            }
        } catch {
            showToast('Error de conexión al actualizar el precio.', 'error');
        } finally {
            setInvSavingId(null);
        }
    };

    // Categorías de producto: las creadas por el usuario + las ya usadas en el catálogo
    const [categoriasList, setCategoriasList] = useState<string[]>([]);
    const categoriasDisponibles = Array.from(new Set([
        ...categoriasList,
        ...Object.values(productDB).map(p => (p.CATEGORIA || '').trim().toUpperCase()).filter(Boolean)
    ])).sort();

    // Google Sheets Connection State
    const [sheetsConnected, setSheetsConnected] = useState(false);
    const [sheetsProductCount, setSheetsProductCount] = useState(0);
    const [sheetsLastSync, setSheetsLastSync] = useState<string | null>(null);
    const [sheetsSyncing, setSheetsSyncing] = useState(false);
    const [sheetsUrl, setSheetsUrl] = useState<string | null>(null);
    const [showSheetsUrlModal, setShowSheetsUrlModal] = useState(false);
    const [sheetsUrlInput, setSheetsUrlInput] = useState('');

    // Flash Feedback System (Phase 10)
    const [scanStatus, setScanStatus] = useState<'idle' | 'success' | 'error'>('idle');
    const [isFlashing, setIsFlashing] = useState(false);

    // UI Grouping State
    const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});

    // Control Inputs (Escaneo Individual)
    const [batchName, setBatchName] = useState("");
    const [proveedor, setProveedor] = useState("");
    const [listaProveedores, setListaProveedores] = useState<string[]>([]);
    const [upc, setUpc] = useState("");
    const [serial, setSerial] = useState("");
    const [qty, setQty] = useState("");
    const [note, setNote] = useState("");
    const [keepUpc, setKeepUpc] = useState(false);
    const [isClient, setIsClient] = useState(false);

    // File Input Ref for CSV Upload
    const fileInputRef = useRef<HTMLInputElement>(null);

    // UI State
    const [toasts, setToasts] = useState<Toast[]>([]);
    const [isAudioEnabled, setIsAudioEnabled] = useState(true);
    const [speechRate, setSpeechRate] = useState<number>(1.0);
    const [deleteConfirm, setDeleteConfirm] = useState<{ id: string | null; type: 'record' | 'session' }>({ id: null, type: 'record' });
    const [holdedInvoicingId, setHoldedInvoicingId] = useState<string | null>(null);

    // Refs para control de focus
    const upcRef = useRef<HTMLInputElement>(null);
    const serialRef = useRef<HTMLInputElement>(null);
    const qtyRef = useRef<HTMLInputElement>(null);
    const noteRef = useRef<HTMLInputElement>(null);
    const modalNameRef = useRef<HTMLInputElement>(null);

    // Título de lote estilo factura: fecha + consecutivo del día (ej. 20260710-001)
    const nextLoteNumber = (sessions: HistorySession[]) => {
        const now = new Date();
        const dayKey = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
        let maxSeq = 0;
        sessions.forEach(s => {
            const m = (s.lote || '').match(new RegExp(`^${dayKey}-(\\d{1,4})$`));
            if (m) maxSeq = Math.max(maxSeq, parseInt(m[1], 10));
        });
        return `${dayKey}-${String(maxSeq + 1).padStart(3, '0')}`;
    };

    // Inicialización (Client-side)
    useEffect(() => {
        setIsClient(true);
        setBatchName(nextLoteNumber([]));

        // Auth: fetch current user
        fetch('/api/auth/me').then(r => r.json()).then(data => {
            if (data.success && data.user) setCurrentUser(data.user);
        }).catch(() => {});

        // Pre-cargar voces de TTS (Fix para macOS/Safari donde la primera vez retorna vacío)
        if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
            window.speechSynthesis.getVoices();
            window.speechSynthesis.onvoiceschanged = () => {
                window.speechSynthesis.getVoices();
            };
        }

        // Cargar Backup de Escaneos
        const saved = safeGetItem('scanner_backup');
        if (saved) {
            try {
                const parsed = JSON.parse(saved);
                if (parsed && parsed.length > 0) {
                    if (confirm(`Recuperación de sesión: Se encontraron ${parsed.length} registros no exportados.\n¿Deseas recuperarlos?`)) {
                        setRecords(parsed);
                        setBatchName(parsed[parsed.length - 1].Lote);
                    } else {
                        localStorage.removeItem('scanner_backup');
                    }
                }
            } catch (e) {
                console.error("Error cargando backup", e);
            }
        }

        // Fetch Data from Neon Postgres (Products, Sessions, and Sheets URL)
        const fetchRemoteData = async () => {
            try {
                // Fetch user's sheets URL first
                const sheetsUrlRes = await fetch('/api/user/sheets-url');
                const sheetsUrlData = await sheetsUrlRes.json();
                if (sheetsUrlData.success) {
                    setSheetsUrl(sheetsUrlData.sheetsUrl || null);
                }

                // Products
                const prodRes = await fetch('/api/products');
                const prodData = await prodRes.json();
                if (prodData.success && prodData.data) {
                    setProductDB(prodData.data);
                    setSheetsConnected(prodData.sheetsConnected === true);
                    if (prodData.sheetsConnected) {
                        setSheetsProductCount(Object.keys(prodData.data).length);
                        setSheetsLastSync(prodData.lastSheetsUpdate || new Date().toISOString());
                    }
                }

                // Sessions
                const sessRes = await fetch('/api/sessions');
                const sessData = await sessRes.json();
                if (sessData.success && sessData.data) {
                    setSavedSessions(sessData.data);
                    // Ajustar el consecutivo del lote según las sesiones ya guardadas hoy
                    setBatchName(prev => (prev && !/^\d{8}-\d{3,4}$/.test(prev)) ? prev : nextLoteNumber(sessData.data));
                }
            } catch (err) {
                console.error("Error fetching remote data:", err);
                showToast("Error de conexión con la nube", "error");
            }
        };
        fetchRemoteData();

        // Cargar Historial de Proveedores
        const savedProviders = safeGetItem('scanner_proveedores');
        if (savedProviders) {
            try {
                const parsedProviders = JSON.parse(savedProviders);
                if (Array.isArray(parsedProviders)) setListaProveedores(parsedProviders);
            } catch (e) {
                console.error("Error cargando proveedores", e);
            }
        }

        const savedMeta = safeGetItem('scanner_meta');
        if (savedMeta) {
            try {
                const parsedMeta = JSON.parse(savedMeta);
                if (parsedMeta && typeof parsedMeta === 'object') {
                    if (typeof parsedMeta.total === 'number') setMetaTotal(parsedMeta.total);
                    if (parsedMeta.items && typeof parsedMeta.items === 'object') setMetaItems(parsedMeta.items);
                    if (typeof parsedMeta.text === 'string') setMetaText(parsedMeta.text);
                }
            } catch (e) { console.error("Error cargando meta", e); }
        }

        const savedCategorias = safeGetItem('scanner_categorias');
        if (savedCategorias) {
            try {
                const parsedCategorias = JSON.parse(savedCategorias);
                if (Array.isArray(parsedCategorias)) setCategoriasList(parsedCategorias);
            } catch (e) {
                console.error("Error cargando categorías", e);
            }
        }
    }, []);

    // Foco al cerrar el modal / entrar al escáner: si ya hay un producto reconocido,
    // el siguiente paso es el serial (o la cantidad), no volver al UPC.
    useEffect(() => {
        if (!isClient || showNewProductModal || view !== 'SCANNER') return;
        if (matchedProduct) {
            if (mode === 'UPC_SERIAL') serialRef.current?.focus();
            else qtyRef.current?.focus();
        } else {
            upcRef.current?.focus();
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [isClient, showNewProductModal, view]);

    // Guardado seguro en localStorage: setItem LANZA si la cuota está llena (sesiones
    // grandes) o en modo privado, y una excepción en un efecto tumba toda la app.
    const safeSetItem = (key: string, value: string) => {
        try {
            localStorage.setItem(key, value);
        } catch (e) {
            console.warn(`localStorage lleno o no disponible; se omite el respaldo local de ${key}`, e);
        }
    };
    const safeGetItem = (key: string): string | null => {
        try { return localStorage.getItem(key); } catch { return null; }
    };

    // Carga del inventario cuando se entra por URL directa a /inventario
    useEffect(() => {
        if (isClient && view === 'INVENTARIO' && invRows === null && !invLoading) cargarInventario();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [isClient, view]);

    // Manejo de LocalStorage Backup
    useEffect(() => {
        if (isClient && records.length > 0) {
            safeSetItem('scanner_backup', JSON.stringify(records));
        } else if (isClient) {
            try { localStorage.removeItem('scanner_backup'); } catch { /* no-op */ }
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [records, isClient]);

    // Manejo de Base de Datos LocalStorage
    useEffect(() => {
        if (isClient && Object.keys(productDB).length > 0) {
            safeSetItem('scanner_product_db', JSON.stringify(productDB));
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [productDB, isClient]);

    // Manejo Persistencia Historial de Sesiones
    useEffect(() => {
        if (isClient) {
            safeSetItem('scanner_history_sessions', JSON.stringify(savedSessions));
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [savedSessions, isClient]);

    // Manejo Persistencia Proveedores
    useEffect(() => {
        if (isClient && listaProveedores.length > 0) {
            safeSetItem('scanner_proveedores', JSON.stringify(listaProveedores));
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [listaProveedores, isClient]);

    // Manejo Persistencia Categorías creadas por el usuario
    useEffect(() => {
        if (isClient && categoriasList.length > 0) {
            safeSetItem('scanner_categorias', JSON.stringify(categoriasList));
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [categoriasList, isClient]);

    // Persistencia de la meta del ingreso (sobrevive recargas mientras se escanea)
    useEffect(() => {
        if (!isClient) return;
        if (metaTotal !== null || Object.keys(metaItems).length > 0) {
            safeSetItem('scanner_meta', JSON.stringify({ total: metaTotal, items: metaItems, text: metaText }));
        } else {
            try { localStorage.removeItem('scanner_meta'); } catch { /* no-op */ }
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [metaTotal, metaItems, metaText, isClient]);

    // Retroactividad: Si cambia la moneda global o la TRM, actualizar todos los registros activos en la sesión actual.
    // USD = puro dólares (sin conversión). COP = ingreso en USD con conversión a pesos vía TRM.
    useEffect(() => {
        const currentExRate = parseFloat(exchangeRate) || 0;
        setRecords(prev => {
            if (prev.length === 0) return prev;
            let needsUpdate = false;
            const updated = prev.map(r => {
                const targetTasa = currency === 'COP' ? currentExRate : 1;
                if (r.Moneda !== currency || r.TasaCambio !== targetTasa) {
                    needsUpdate = true;
                    const itemTotalCost = r.Cantidad * r.CostoUnitario;
                    // COP mode: multiply USD cost by TRM. USD mode: keep raw USD.
                    const finalCostoTotalCOP = currency === 'COP' ? (itemTotalCost * currentExRate) : itemTotalCost;
                    return {
                        ...r,
                        Moneda: currency,
                        TasaCambio: targetTasa,
                        CostoTotalCOP: finalCostoTotalCOP
                    };
                }
                return r;
            });
            return needsUpdate ? updated : prev;
        });
    }, [currency, exchangeRate]);

    const showToast = (message: string, type: 'success' | 'error' | 'info' = 'success') => {
        const id = Date.now();
        setToasts((prev) => [...prev, { message, type, id }]);
        setTimeout(() => {
            setToasts((prev) => prev.filter((t) => t.id !== id));
        }, 4000);
    };

    const playBeep = (type: 'success' | 'error' | 'warning' | 'duplicate') => {
        try {
            const ctx = new (window.AudioContext || (window as any).webkitAudioContext)();
            if (type === 'success') {
                // Satisfying triple-chime (cash register feel)
                const notes = [523.25, 659.25, 783.99]; // C5, E5, G5 (major chord)
                notes.forEach((freq, i) => {
                    const osc = ctx.createOscillator();
                    const gain = ctx.createGain();
                    osc.type = 'sine';
                    osc.frequency.setValueAtTime(freq, ctx.currentTime + i * 0.08);
                    gain.gain.setValueAtTime(0.25, ctx.currentTime + i * 0.08);
                    gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + i * 0.08 + 0.25);
                    osc.connect(gain).connect(ctx.destination);
                    osc.start(ctx.currentTime + i * 0.08);
                    osc.stop(ctx.currentTime + i * 0.08 + 0.25);
                });
            } else if (type === 'warning') {
                // Questioning two-tone (low-high, like "huh?")
                const osc = ctx.createOscillator();
                const gain = ctx.createGain();
                osc.type = 'triangle';
                osc.frequency.setValueAtTime(330, ctx.currentTime);
                osc.frequency.setValueAtTime(440, ctx.currentTime + 0.15);
                osc.frequency.setValueAtTime(330, ctx.currentTime + 0.3);
                gain.gain.setValueAtTime(0.3, ctx.currentTime);
                gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + 0.45);
                osc.connect(gain).connect(ctx.destination);
                osc.start(ctx.currentTime);
                osc.stop(ctx.currentTime + 0.45);
            } else if (type === 'duplicate') {
                // Rapid descending triple-beep ("ya lo tienes") — high→mid→low
                const notes = [880, 660, 440];
                notes.forEach((freq, i) => {
                    const osc = ctx.createOscillator();
                    const gain = ctx.createGain();
                    osc.type = 'sawtooth';
                    osc.frequency.setValueAtTime(freq, ctx.currentTime + i * 0.1);
                    gain.gain.setValueAtTime(0.2, ctx.currentTime + i * 0.1);
                    gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + i * 0.1 + 0.08);
                    osc.connect(gain).connect(ctx.destination);
                    osc.start(ctx.currentTime + i * 0.1);
                    osc.stop(ctx.currentTime + i * 0.1 + 0.08);
                });
            } else {
                // Harsh low double-beep for error
                [0, 0.18].forEach(offset => {
                    const osc = ctx.createOscillator();
                    const gain = ctx.createGain();
                    osc.type = 'square';
                    osc.frequency.setValueAtTime(280, ctx.currentTime + offset);
                    gain.gain.setValueAtTime(0.35, ctx.currentTime + offset);
                    gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + offset + 0.12);
                    osc.connect(gain).connect(ctx.destination);
                    osc.start(ctx.currentTime + offset);
                    osc.stop(ctx.currentTime + offset + 0.12);
                });
            }
        } catch (e) {
            // Web Audio API not available, silently fail
        }
    };

    const triggerFeedback = (status: 'success' | 'error' | 'duplicate') => {
        setScanStatus(status === 'duplicate' ? 'error' : status);
        setIsFlashing(true);
        if (isAudioEnabled) playBeep(status);
        setTimeout(() => {
            setIsFlashing(false);
            setScanStatus('idle');
        }, 200);
    };

    // Herramienta de migración One-Time de LocalStorage a Postgres
    const migrateLocalToCloud = async () => {
        if (!confirm("⚠️ MIGRACIÓN A LA NUBE: Esto enviará todos tus productos y el historial de sesiones guardadas localmente hacia la Base de Datos Neon. Asegúrate de tener conexión. ¿Continuar con la migración?")) {
            return;
        }

        try {
            showToast("Iniciando Migración... Sincronizando catálogo", "info");

            // 1. Migrar Catálogo de Productos
            const savedDB = safeGetItem('scanner_product_db');
            if (savedDB) {
                const parsedDB = JSON.parse(savedDB);
                const productsArray = Object.values(parsedDB) as Product[];

                let successCount = 0;
                for (const prod of productsArray) {
                    try {
                        await fetch('/api/products', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify(prod)
                        });
                        successCount++;
                    } catch (e) {
                        console.error("Failed to migrate product:", prod.UPC);
                    }
                }
                showToast(`Catálogo: ${successCount} productos sincronizados.`, "success");
            }

            // 2. Migrar Sesiones Históricas
            showToast("Migrando Historial de Sesiones...", "info");
            const savedHistory = safeGetItem('scanner_history_sessions');
            if (savedHistory) {
                const parsedHistory = JSON.parse(savedHistory) as HistorySession[];

                let sessionCount = 0;
                for (const session of parsedHistory) {
                    try {
                        const payload = {
                            id: session.id,
                            date: session.fecha,
                            batchName: session.lote,
                            proveedor: session.proveedor,
                            totalItems: session.totalUnidades,
                            totalCop: session.costoTotalCOP,
                            records: session.records
                        };

                        await fetch('/api/sessions', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify(payload)
                        });
                        sessionCount++;
                    } catch (e) {
                        console.error("Failed to migrate session:", session.id);
                    }
                }
                showToast(`Historial: ${sessionCount} sesiones migradas a la nube.`, "success");
            }

            showToast("MIGRACIÓN COMPLETA ✅ Recarga la página para ver los datos frescos.", "success");

        } catch (error) {
            console.error("Error global de migración:", error);
            showToast("Hubo un error fatal durante la migración.", "error");
        }
    };

    // Contador de Sesión actual por UPC
    const getSessionScanCount = (targetUpc: string) => {
        return records.filter(r => r.UPC === targetUpc).reduce((total, r) => total + r.Cantidad, 0);
    };

    const handleFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0];
        if (!file) return;

        Papa.parse(file, {
            header: true,
            skipEmptyLines: true,
            complete: (results) => {
                const newDB: Record<string, Product> = { ...productDB };
                const newProductsToUpload: Product[] = [];
                let addedCount = 0;

                results.data.forEach((row: any) => {
                    const upcKey = Object.keys(row).find(k => {
                        const col = k.trim().toUpperCase();
                        return col.includes('UPC') || col.includes('EAN') || col.includes('BARCODE') || col.includes('CÓDIGO') || col === 'CODIGO';
                    });
                    const nameKey = Object.keys(row).find(k => {
                        const col = k.trim().toUpperCase();
                        return col.includes('NOMBRE') || col.includes('NAME') || col.includes('DESCRIPCION') || col.includes('PRODUCTO');
                    });
                    const skuKey = Object.keys(row).find(k => {
                        const col = k.trim().toUpperCase();
                        return col.includes('SKU') || col.includes('REF');
                    });
                    const imgKey = Object.keys(row).find(k => {
                        const col = k.trim().toUpperCase();
                        return col.includes('IMAGEN') || col.includes('IMAGE') || col.includes('URL') || col.includes('FOTO') || col.includes('PIC');
                    });

                    const _upc = upcKey ? row[upcKey]?.trim() : '';
                    const _nombre = nameKey ? row[nameKey]?.trim() : '';
                    const _sku = skuKey ? row[skuKey]?.trim() : '';
                    const _imagen = imgKey ? row[imgKey]?.trim() : '';

                    if (_upc) {
                        const newProd = { UPC: _upc, NOMBRE: _nombre, SKU: _sku, IMAGEN: _imagen, LastCost: 0 };
                        newDB[_upc] = newProd;
                        newProductsToUpload.push(newProd);
                        addedCount++;
                    }
                });

                if (addedCount > 0) {
                    // 1. Update React State Optimistically
                    setProductDB(newDB);
                    if (matchedProduct && newDB[matchedProduct.UPC]) {
                        setMatchedProduct(newDB[matchedProduct.UPC]);
                    }

                    // 2. Synchronize ONLY New Batch to Neon Cloud Database
                    fetch('/api/products', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify(newProductsToUpload)
                    })
                    .then(res => res.json())
                    .then(data => {
                        if (data.success) {
                            const imagesCount = newProductsToUpload.filter(p => p.IMAGEN && p.IMAGEN.trim() !== '').length;
                            if (imagesCount === 0) {
                                const headers = results.data[0] ? Object.keys(results.data[0]).join(', ') : 'Ninguna';
                                showToast(`⚠️ Productos guardados en la Nube SIN FOTOS. Revisa columnas: [ ${headers} ].`, 'error');
                            } else {
                                showToast(`📦 Nube actualizada: ${data.count || addedCount} procesados (${imagesCount} con foto).`, 'success');
                            }
                        } else {
                            showToast(`❌ Error guardando en la Nube: ${data.error}`, 'error');
                        }
                    })
                    .catch(err => {
                        console.error("Batch UPSERT Error:", err);
                        showToast(`❌ Error de red al sincronizar Excel con la Nube.`, 'error');
                    });

                } else {
                    showToast(`Error: No se encontró la columna "UPC". Asegúrate de incluir NOMBRE, UPC, SKU e IMAGEN.`, 'error');
                }

                if (fileInputRef.current) fileInputRef.current.value = "";
                upcRef.current?.focus();
            },
            error: (error) => {
                showToast(`Error leyendo el archivo: ${error.message}`, 'error');
            }
        });
    };

    const triggerFileInput = () => fileInputRef.current?.click();

    const clearFields = () => {
        setSerial("");
        setQty("");
        setNote("");

        if (!keepUpc) {
            setUpc("");
            setMatchedProduct(null);
            upcRef.current?.focus();
        } else {
            if (mode === 'UPC_SERIAL') serialRef.current?.focus();
            else qtyRef.current?.focus();
        }
    };

    // Phase 12: TTS Voice Feedback (Mejorado con voces femeninas)
    const speakProduct = (name: string) => {
        if (!isAudioEnabled) return;

        if ('speechSynthesis' in window) {
            window.speechSynthesis.cancel(); // Detener cualquier lectura anterior

            // Leemos solo el nombre del producto de forma natural
            const utterance = new SpeechSynthesisUtterance(name);
            utterance.lang = 'es-ES';
            utterance.rate = speechRate;  // Velocidad controlada por el usuario
            utterance.pitch = 1.0; // Tono natural

            // Intentar cargar la mejor voz femenina en español disponible en el sistema.
            const voices = window.speechSynthesis.getVoices();

            // En macOS 'Paulina' (MX) o 'Monica' (ES) son excelentes. 'Sabina', 'Helena' en Windows, etc.
            const preferredVoices = ['Paulina', 'Monica', 'Sabina', 'Helena'];
            let selectedVoice = null;

            for (const pName of preferredVoices) {
                selectedVoice = voices.find(v => v.name.includes(pName));
                if (selectedVoice) break;
            }

            // Fallback si no hay premium: Buscar cualquier voz que sea 'es-' y tenga 'Female' o 'Mujer' si fuese posible detectar (difícil en web API), o simplemente la primera 'es-'.
            if (!selectedVoice) {
                selectedVoice = voices.find(v => v.lang.startsWith('es-MX')) || voices.find(v => v.lang.startsWith('es-ES')) || voices.find(v => v.lang.startsWith('es'));
            }

            if (selectedVoice) {
                utterance.voice = selectedVoice;
            }

            window.speechSynthesis.speak(utterance);
        }
    };

    // Los lectores de código de barras escriben como teclado en inglés: en teclado español
    // el guion llega como comilla ('), el guion bajo como (?)... Si el código tal cual no
    // existe, se prueban esas variantes para encontrar el producto real.
    const resolveUpc = (raw: string) => {
        const t = raw.trim();
        if (!t || productDB[t]) return t;
        const variantes = [
            t.replace(/'/g, '-'),
            t.replace(/'/g, ''),
            t.replace(/-/g, ''),
            t.replace(/\?/g, '_'),
            t.replace(/_/g, '-'),
            t.replace(/[^A-Za-z0-9]/g, ''),
        ];
        return variantes.find(v => v && productDB[v]) || t;
    };

    const processUpcScan = (override?: string) => {
        const upcVal = resolveUpc(override ?? upc);
        if (!upcVal) return;
        if (upcVal !== upc.trim()) setUpc(upcVal); // dejar el código real para el registro

        if (productDB[upcVal]) {
            setMatchedProduct(productDB[upcVal]);
            setUnknownUpc(null);
            speakProduct(productDB[upcVal].NOMBRE);

            // Expand latest group automatically and close others briefly for focus
            setExpandedGroups((prev) => ({ ...prev, [upcVal]: true }));

            if (mode === 'UPC_SERIAL') serialRef.current?.focus();
            else qtyRef.current?.focus();
        } else {
            // Product not found — show inline prompt instead of auto-opening modal
            setUnknownUpc(upcVal);
            setMatchedProduct(null);
            if (isAudioEnabled) playBeep('warning');
            showToast(`⚠️ Producto no encontrado: ${upcVal}`, 'error');
        }
    };

    const [photoBusy,setPhotoBusy]=useState(false);
    const [photoInfo,setPhotoInfo]=useState<{key:string;message?:string;version?:string;published?:string;rows?:{row:number;previous:string}[]}|null>(null);
    const editingPhoto=!!(invEditHoldedId||productDB[newProductForm.UPC]);
    const photoKey=JSON.stringify([newProductForm,invEditHoldedId]);
    const photoPanel=photoInfo?.key===photoKey?photoInfo:null;
    const initialPhoto=productDB[newProductForm.UPC]?.IMAGEN || invRows?.find(r=>r.holdedId===invEditHoldedId)?.imagen || '';
    const changedPhoto=editingPhoto && newProductForm.IMAGEN.trim()!==initialPhoto;
    const syncPhoto=async(apply=false)=>{
        if(photoBusy) return;
        const {UPC,SKU,NOMBRE,CATEGORIA}=newProductForm;
        const IMAGEN=newProductForm.IMAGEN.trim();
        const original=productDB[UPC];
        if(original && (SKU!==original.SKU || NOMBRE!==original.NOMBRE || CATEGORIA!==(original.CATEGORIA||''))){
            showToast('Guarda los demás cambios por separado antes de sincronizar la foto.','error');return;
        }
        setPhotoBusy(true);
        try{
            const res=await fetch('/api/product-photo',{method:'POST',headers:{'Content-Type':'application/json'},
                body:JSON.stringify({UPC,SKU,NOMBRE,IMAGEN,holdedId:invEditHoldedId,action:apply?'apply':'preview',version:photoPanel?.version})});
            const data=await res.json();
            if(!res.ok){setPhotoInfo({key:photoKey,message:data.error});return;}
            if(!apply){setPhotoInfo({...data,key:photoKey});return;}
            setProductDB(prev=>({...prev,[UPC]:{...prev[UPC],IMAGEN}}));
            setInvRows(prev=>prev?.map(r=>r.upc===UPC && r.sku===SKU?{...r,imagen:IMAGEN}:r)??prev);
            setPhotoInfo({key:photoKey,published:data.published,message:'Foto guardada en Ingresados, Holded y PRODUCTOS. '+(data.published===IMAGEN?'Ya aparece en Lista en Vivo.':'Publicación pendiente de verificar. Consulta de nuevo en unos minutos.')});
        }catch{setPhotoInfo({key:photoKey,message:'Sin confirmación del servidor. Revisa la ficha antes de reintentar.'});}
        finally{setPhotoBusy(false);}
    };

    const handleSaveNewProduct = async () => {
        if(photoBusy) return;
        if(changedPhoto) return syncPhoto(!!photoPanel?.version);
        const { UPC, NOMBRE, SKU, IMAGEN, CATEGORIA } = newProductForm;
        if (!NOMBRE.trim()) {
            showToast("El nombre del producto es obligatorio.", 'error');
            return;
        }

        // Verificación anti-voleo: si va sin categoría o sin imagen, confirmar antes de guardar
        const sinCategoria = !(CATEGORIA || '').trim();
        const sinImagen = !(IMAGEN || '').trim();
        if (sinCategoria || sinImagen) {
            const faltantes = sinCategoria && sinImagen ? 'CATEGORÍA ni IMAGEN' : sinCategoria ? 'CATEGORÍA' : 'IMAGEN';
            if (!confirm(`⚠️ Vas a guardar "${NOMBRE.trim()}" sin ${faltantes}.\n\n¿Deseas guardarlo así de todas formas?\n\n(Cancelar te devuelve al formulario para completarlo)`)) {
                if (isAudioEnabled) playBeep('warning');
                return; // de vuelta al formulario, sin guardar
            }
        }

        const newProd: Product = { UPC, NOMBRE: NOMBRE.trim(), SKU: SKU.trim(), IMAGEN, CATEGORIA: (CATEGORIA || '').trim(), LastCost: 0 };
        // Tanto crear como editar sincronizan con Holded (el backend crea o actualiza sin duplicar)
        const isNewProduct = !productDB[UPC];

        try {
            const res = await fetch('/api/products', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ ...newProd, syncHolded: true, crearNuevo: isNewProduct && !invEditHoldedId, holdedId: invEditHoldedId || undefined })
            });
            const data = await res.json();

            if (!data.success && data.codigoExistente) {
                // Otro dispositivo ya usó este código: asignar el siguiente libre y dejar que el usuario vuelva a guardar
                if (/^U\d{8}-?\d{3,4}$/.test(UPC)) {
                    const nuevo = await siguienteCodigoInterno();
                    setNewProductForm(prev => ({ ...prev, UPC: nuevo }));
                    setUpc(nuevo);
                    showToast(`El código ${UPC} ya estaba usado por otro producto. Se asignó ${nuevo}; revisa y guarda de nuevo.`, 'error');
                } else {
                    showToast(data.error, 'error');
                }
                triggerFeedback('error');
                return;
            }

            if (data.success) {
                // Optimistic UI Update
                setProductDB(prev => ({ ...prev, [UPC]: { ...prev[UPC], ...newProd } }));
                // Si se editó desde Inventario, reflejarlo en la tabla sin volver a consultar Holded
                setInvRows(prev => prev ? prev.map(r => (invEditHoldedId ? r.holdedId === invEditHoldedId : r.upc === UPC) ? { ...r, upc: UPC, nombre: newProd.NOMBRE, sku: newProd.SKU, imagen: newProd.IMAGEN, categoria: newProd.CATEGORIA } : r) : prev);
                setInvEditHoldedId(null);
                if (view === 'SCANNER') {
                    setMatchedProduct(newProd);
                    speakProduct(newProd.NOMBRE);
                }
                setShowNewProductModal(false);

                if (data.holded?.ok) {
                    const enHolded = data.holded.action === 'updated' ? 'actualizado en Holded' : 'creado en Holded';
                    showToast(isNewProduct
                        ? `Producto ${enHolded}${data.holded.imageUploaded ? ' (con imagen)' : ''}.`
                        : `Producto actualizado en la nube y ${enHolded}.`, 'success');
                } else if (data.holded) {
                    showToast(`Producto guardado en la nube, pero Holded falló: ${data.holded.error}`, 'error');
                } else {
                    showToast(isNewProduct ? "Producto creado en la nube al instante." : "Producto actualizado en la nube.", 'success');
                }

                if (view === 'SCANNER') {
                    // Auto-expand the newly created group
                    setExpandedGroups((prev) => ({ ...prev, [newProd.UPC]: true }));
                    if (mode === 'UPC_SERIAL') serialRef.current?.focus();
                    else qtyRef.current?.focus();
                }
            } else {
                showToast("Error al guardar en la nube: " + data.error, 'error');
            }
        } catch (error) {
            console.error("Error saving product to cloud:", error);
            showToast("Error de conexión al intentar guardar.", 'error');
        }
    };

    // Crear factura de compra en Holded a partir de una sesión del historial
    const handleCreateHoldedInvoice = async (session: HistorySession) => {
        if (!session.proveedor) {
            showToast("La sesión no tiene proveedor. Reábrela, asigna el proveedor y guárdala de nuevo.", 'error');
            return;
        }

        const confirmMsg = session.holdedInvoiceNum
            ? `Esta sesión YA tiene la factura ${session.holdedInvoiceNum} en Holded. ¿Crear OTRA factura de compra?`
            : `¿Crear factura de compra en Holded para "${session.lote}" (${session.totalUnidades} unidades, ${formatMoney(session.costoTotalCOP, 'COP')}) a nombre de "${session.proveedor}"?`;
        if (!confirm(confirmMsg)) return;

        setHoldedInvoicingId(session.id);
        try {
            const res = await fetch('/api/holded/purchase-invoice', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ sessionId: session.id, force: !!session.holdedInvoiceNum })
            });
            const data = await res.json();

            if (data.success) {
                setSavedSessions(prev => prev.map(s => s.id === session.id
                    ? { ...s, holdedInvoiceId: data.holdedInvoiceId, holdedInvoiceNum: data.invoiceNum }
                    : s));
                let msg = `Factura ${data.invoiceNum} creada en Holded a nombre de ${data.supplierName} (${data.lineCount} líneas).`;
                if (data.supplierCreated) msg += ` El proveedor se creó nuevo en Holded.`;
                if (data.createdProducts > 0) msg += ` Se crearon ${data.createdProducts} productos que no existían en Holded.`;
                showToast(msg, 'success');
            } else if (data.alreadyInvoiced) {
                setSavedSessions(prev => prev.map(s => s.id === session.id
                    ? { ...s, holdedInvoiceNum: data.invoiceNum }
                    : s));
                showToast(`Esta sesión ya tiene la factura ${data.invoiceNum} en Holded.`, 'info');
            } else {
                showToast(`No se pudo crear la factura en Holded: ${data.error}`, 'error');
            }
        } catch (error) {
            console.error("Error creando factura en Holded:", error);
            showToast("Error de conexión al crear la factura en Holded.", 'error');
        } finally {
            setHoldedInvoicingId(null);
        }
    };

    // Copiar la sesión al portapapeles en formato para pegar en Excel/Sheets:
    // mismas columnas y orden del export (FECHA → PROVEEDOR), sin la de imagen.
    const copySessionToClipboard = async (session: HistorySession) => {
        const recordsToCopy = session.records;
        if (!recordsToCopy || recordsToCopy.length === 0) {
            showToast("No hay registros para copiar.", 'error');
            return;
        }

        const exportMode = recordsToCopy[0].Moneda;

        const rows = recordsToCopy.map(r => {
            let fechaFormatted = r.FechaHora;
            try {
                const datePart = r.FechaHora.split(' ')[0].replace(/,+$/, '');
                const [year, month, day] = datePart.split('-');
                if (year && month && day) fechaFormatted = `${day.replace(/,+$/, '')}/${month}/${year}`;
            } catch (e) { /* mantener original */ }

            const cols: (string | number)[] = [fechaFormatted, r.Serial || '', r.UPC, r.SKU, r.Nombre, r.CostoUnitario];
            if (exportMode === 'COP') {
                cols.push(r.TasaCambio, r.CostoTotalCOP);
            } else {
                cols.push(r.CostoUnitario * r.Cantidad);
            }
            cols.push(session.proveedor || r.Proveedor || '');
            return cols;
        }).sort((a, b) => String(a[4]).localeCompare(String(b[4]))); // por NOMBRE, como el Excel

        // TSV: al pegar, cada valor cae en su propia columna
        const tsv = rows.map(cols => cols.map(c => String(c ?? '').replace(/[\t\n\r]+/g, ' ')).join('\t')).join('\n');

        try {
            await navigator.clipboard.writeText(tsv);
            showToast(`${rows.length} filas copiadas (fecha → proveedor). Pégalas en tu Excel con Ctrl+V.`, 'success');
        } catch (error) {
            console.error("Error copiando al portapapeles:", error);
            showToast("No se pudo copiar al portapapeles. Intenta de nuevo.", 'error');
        }
    };

    // Producto usado / open box / sin código de barras: generar un UPC interno único
    // (U + fecha + consecutivo del día, ej. U20261001-001) y abrir el formulario como USADO.
    const siguienteCodigoInterno = async (): Promise<string> => {
        const now = new Date();
        const dayKey = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
        // Solo letras y números: un guion lo escribe el lector como comilla en teclado español.
        const prefix = `U${dayKey}`;
        // El consecutivo lo da el servidor (base de datos) para que dos dispositivos nunca generen el mismo código
        try {
            const res = await fetch(`/api/products/next-code?prefix=${prefix}`);
            const data = await res.json();
            if (data.success && data.code) return data.code as string;
        } catch { /* sin conexión: cálculo local */ }
        let maxSeq = 0;
        Object.keys(productDB).forEach(k => { const m = k.match(new RegExp(`^${prefix}-?(\\d{3,4})$`)); if (m) maxSeq = Math.max(maxSeq, parseInt(m[1], 10)); });
        return `${prefix}${String(maxSeq + 1).padStart(3, '0')}`;
    };
    const iniciarProductoSinUpc = async (condicion: Condicion = 'U') => {
        const codigo = await siguienteCodigoInterno();
        setUpc(codigo);
        setUnknownUpc(null);
        setMatchedProduct(null);
        setNewProductCondicion(condicion);
        setNewProductForm({ UPC: codigo, NOMBRE: '', SKU: '', IMAGEN: '', CATEGORIA: '' });
        setPhotoInfo(null); setShowNewProductModal(true);
        showToast(`Código interno generado: ${codigo}. Escribe el nombre del producto.`, 'info');
        setTimeout(() => modalNameRef.current?.focus(), 150);
    };

    // ====== Tirilla para usados / open box (impresora térmica 58mm) ======
    const condicionDeRegistro = (r: InventoryRecord): 'USADO' | 'OPEN BOX' | null => {
        const sku = (r.SKU || productDB[r.UPC]?.SKU || '').toUpperCase();
        if (sku.endsWith('-O')) return 'OPEN BOX';
        if (sku.endsWith('-U') || /^U\d{8}-?\d{3,4}$/.test(r.UPC)) return 'USADO';
        return null;
    };
    const barcodeSvg = (value: string, height: number) => {
        try {
            const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
            JsBarcode(svg, value, { format: 'CODE128', displayValue: false, width: 2, height, margin: 0 });
            return svg.outerHTML;
        } catch { return ''; }
    };
    const imprimirTirilla = (r: InventoryRecord) => {
        const condicion = condicionDeRegistro(r) || 'USADO';
        const nombre = (r.Nombre || productDB[r.UPC]?.NOMBRE || r.UPC).toUpperCase();
        const sku = r.SKU || productDB[r.UPC]?.SKU || '';
        const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        const fecha = (r.FechaHora || '').split(' ')[0].replace(/,+$/, '');
        const html = `<!doctype html><html lang="es"><head><meta charset="utf-8"><title>Tirilla ${esc(r.UPC)}</title>
<style>
  @page { size: 58mm auto; margin: 3mm; }
  body { font-family: Arial, Helvetica, sans-serif; color: #000; margin: 0; width: 52mm; }
  .h { font-size: 8px; letter-spacing: 2px; text-align: center; font-weight: bold; }
  .n { font-size: 13px; font-weight: 900; text-align: center; margin: 6px 0 4px; line-height: 1.15; }
  .cond { text-align: center; margin: 2px 0 6px; }
  .cond span { display: inline-block; border: 2px solid #000; border-radius: 4px; padding: 2px 10px; font-size: 11px; font-weight: 900; letter-spacing: 1.5px; }
  .lbl { font-size: 8px; letter-spacing: 1.5px; text-align: center; font-weight: bold; margin-top: 6px; }
  .bc { text-align: center; margin-top: 3px; }
  .bc svg { max-width: 100%; height: auto; }
  .code { font-family: 'Courier New', monospace; font-size: 11px; font-weight: bold; text-align: center; margin-top: 2px; letter-spacing: 1px; word-break: break-all; }
  .sep { border-top: 1px dashed #000; margin: 7px 0; }
  .f { font-size: 8px; text-align: center; line-height: 1.5; }
</style></head>
<body onload="window.print()">
  <div class="h">INGRESADOS · HACHEVERSO</div>
  <div class="n">${esc(nombre)}</div>
  <div class="cond"><span>${condicion}</span></div>
  <div class="lbl">CÓDIGO</div>
  <div class="bc">${barcodeSvg(r.UPC, 60)}</div>
  <div class="code">${esc(r.UPC)}</div>
  ${r.Serial ? `<div class="sep"></div><div class="lbl">SERIAL</div><div class="bc">${barcodeSvg(r.Serial, 45)}</div><div class="code">${esc(r.Serial)}</div>` : ''}
  <div class="sep"></div>
  <div class="f">${sku ? `SKU ${esc(sku)}<br>` : ''}Ingreso ${esc(fecha)}${r.Lote ? ` · Lote ${esc(r.Lote)}` : ''}</div>
</body></html>`;
        const w = window.open('', '_blank', 'width=420,height=680');
        if (!w) { showToast('El navegador bloqueó la ventana de impresión. Permite ventanas emergentes para este sitio.', 'error'); return; }
        w.document.open(); w.document.write(html); w.document.close();
    };

    // Helper: Generador Inteligente de SKU
    const generateSKU = (name: string, condicion?: Condicion) => {
        if (!name) return "";
        let upperName = name.toUpperCase();
        // Condición del producto: -N nuevo, -O open box, -U usado
        let isOpenBox = upperName.includes("OPEN BOX") || upperName.includes("OPENBOX");
        let isUsed = !isOpenBox && upperName.includes("USADO");

        // Limpiar flags para no ponerlos a la mitad
        let cleanName = upperName
            .replace(/USADO/g, '')
            .replace(/OPEN BOX/g, '')
            .replace(/OPENBOX/g, '')
            .trim();

        // Diccionario de abreviaciones comunes
        const dict: Record<string, string> = {
            "APPLE": "APL", "IPHONE": "IPH", "MACBOOK": "MAC", "AMAZON": "AMZ", "ALEXA": "ALX", "ECHO": "ECHP", "LAVANDA": "LVN",
            "TITANIUM": "TI", "NATURAL": "NAT", "TRANSITIONS": "TRNS", "GRAY": "GRY", "SHINY": "SH", "SKYLER": "SKYL",
            "BLACK": "BLK", "WHITE": "WHT", "BLUE": "BLU", "GREEN": "GRN", "PRO": "PRO", "MAX": "MAX", "PLUS": "PLS"
        };

        // Extraer palabras (separadas por espacio o slash)
        let words = cleanName.split(/[\s/]+/).filter(w => w.length > 0);

        let skuParts = words.map(w => {
            // Si existe en nuestro diccionario exacto
            if (dict[w]) return dict[w];
            // Si empieza por número (ej: 15, 256GB, 84%, 869) lo dejamos tal cual
            if (w.match(/^[0-9]+[A-Z]*%?$/)) return w;
            // Palabras completas comunes que el usuario dejó intactas en el ejemplo
            if (w.length <= 3) return w;
            if (w === "CICLOS" || w === "SAPPHIRE" || w === "CHALKY" || w === "META") return w;

            // Si es 'IPHONE15' pegado, intentar separarlo (caso borde) o dejarlo
            if (w.startsWith("IPHONE")) return w.replace("IPHONE", "IPH");

            // Abreviador Genérico Avanzado (Deja la 1ra letra + siguientes 2 o 3 consonantes)
            let consonants = w.substring(1).replace(/[AEIOUÁÉÍÓÚ]/g, '');
            let abv = w[0] + consonants;
            return abv.substring(0, 4); // max 4 caracteres por palabra desconocida
        });

        const suffix = condicion ? `-${condicion}` : (isUsed ? "-U" : isOpenBox ? "-O" : "-N");
        return skuParts.join('-') + suffix;
    };

    const addRecord = () => {
        const currentBatch = batchName.trim() || `Ingreso ${new Date().toISOString().split('T')[0]}`;
        if (!batchName.trim()) setBatchName(currentBatch);

        const upcVal = upc.trim();
        const serialVal = serial.trim();
        const qtyVal = qty.trim();

        if (!upcVal) {
            showToast("Error: Debes ingresar el UPC.", 'error');
            upcRef.current?.focus();
            return;
        }

        let parsedQty = 0;
        let finalTipo = "";

        if (mode === 'UPC_SERIAL') {
            if (!serialVal) {
                showToast("Error: Debes ingresar el serial.", 'error');
                triggerFeedback('error');
                serialRef.current?.focus();
                return;
            }
            // Protección: Detectar si escanearon el UPC en el campo de serial por error
            if (serialVal === upcVal) {
                showToast(`⚠️ Error: Escaneaste el UPC de nuevo en vez del serial. Escanea el serial del producto.`, 'error');
                triggerFeedback('error');
                setSerial("");
                serialRef.current?.focus();
                return;
            }
            const serialExceptions = ['XBOX', 'META QUEST', 'META', 'RAY-BAN', 'RAYBAN', 'RAY BAN', 'OAKLEY'];
            const productName = (matchedProduct?.NOMBRE || '').toUpperCase();
            const isException = serialExceptions.some(ex => productName.includes(ex));
            const isIMEI = /^\d{15}$/.test(serialVal);
            const isMixedAlphanumeric = /[A-Za-z]/.test(serialVal) && /\d/.test(serialVal); // Has BOTH letters and numbers
            if (!isException && !isIMEI && !isMixedAlphanumeric && !/^[A-Za-z]/.test(serialVal)) {
                showToast(`Error: El serial debe contener letras (o ser un IMEI de 15 dígitos): ${serialVal}`, 'error');
                triggerFeedback('error');
                serialRef.current?.focus();
                serialRef.current?.select();
                return;
            }
            if (records.some(r => r.Serial === serialVal)) {
                showToast(`⚠️ Serial DUPLICADO: ${serialVal} — ya fue ingresado`, 'error');
                triggerFeedback('duplicate');
                serialRef.current?.focus();
                serialRef.current?.select();
                return;
            }
            // Aviso (sin bloquear): el serial ya había entrado en un ingreso guardado
            const sesionPrevia = savedSessions.find(s => (s.records || []).some(r => r.Serial === serialVal));
            if (sesionPrevia) {
                showToast(`⚠️ Ojo: el serial ${serialVal} ya entró en el lote ${sesionPrevia.lote} (${sesionPrevia.fecha}). Se registra de todas formas.`, 'error');
                if (isAudioEnabled) playBeep('duplicate');
            }
            finalTipo = "SERIAL";
            parsedQty = 1;
        } else {
            if (!qtyVal) {
                showToast("Error: Debes ingresar una cantidad.", 'error');
                triggerFeedback('error');
                qtyRef.current?.focus();
                return;
            }
            parsedQty = parseInt(qtyVal, 10);
            if (isNaN(parsedQty) || parsedQty <= 0) {
                showToast("Error: Cantidad inválida.", 'error');
                triggerFeedback('error');
                qtyRef.current?.focus();
                qtyRef.current?.select();
                return;
            }
            // Seguridad: una cantidad enorme casi siempre es un código de barras
            // escaneado por error en el campo de cantidad (modo masivo sin cambiar a serial)
            if (parsedQty > 10000) {
                showToast(`⚠️ Cantidad rechazada (${parsedQty.toLocaleString('es-CO')}). Parece un código de barras escaneado en el campo de CANTIDAD. Máximo permitido: 10.000 unidades.`, 'error');
                triggerFeedback('error');
                setQty("");
                qtyRef.current?.focus();
                return;
            }
            finalTipo = "MASIVO";
        }

        // Calcular Finanzas — heredar costo de registros existentes con el mismo UPC
        const existingRecord = records.find(r => r.UPC === upcVal && r.CostoUnitario > 0);
        const parsedCost = existingRecord ? existingRecord.CostoUnitario : 0;
        const parsedExRate = parseFloat(exchangeRate) || 0;

        let finalCostoTotalCOP = 0;
        if (currency === 'COP') {
            // COP mode: user enters USD price, system converts to COP via TRM
            finalCostoTotalCOP = parsedQty * parsedCost * parsedExRate;
        } else {
            // USD mode: pure dollars, no conversion
            finalCostoTotalCOP = parsedQty * parsedCost;
        }

        const now = new Date();
        const formattedDate = now.getFullYear() + "-" +
            String(now.getMonth() + 1).padStart(2, '0') + "-" +
            String(now.getDate()).padStart(2, '0') + " " +
            String(now.getHours()).padStart(2, '0') + ":" +
            String(now.getMinutes()).padStart(2, '0') + ":" +
            String(now.getSeconds()).padStart(2, '0');

        const activeProvider = proveedor.trim() || 'No Especificado';

        if (proveedor.trim() && !listaProveedores.includes(proveedor.trim())) {
            setListaProveedores(prev => [...prev, proveedor.trim()]);
        }

        if (mode === 'UPC_SERIAL') {
            const newRecord: InventoryRecord = {
                FechaHora: formattedDate,
                Lote: currentBatch,
                Proveedor: activeProvider,
                Tipo: finalTipo,
                UPC: upcVal,
                Nombre: matchedProduct?.NOMBRE || 'N/A',
                SKU: matchedProduct?.SKU || 'N/A',
                Serial: serialVal,
                Cantidad: parsedQty,
                Nota: note.trim(),
                ID: uuidv4().substring(0, 8),
                Moneda: currency,
                CostoUnitario: parsedCost,
                TasaCambio: currency === 'COP' ? parsedExRate : 1,
                CostoTotalCOP: finalCostoTotalCOP,
                Imagen: matchedProduct?.IMAGEN || ''
            };
            setRecords(prev => [newRecord, ...prev]);
        } else {
            // Generación de Códigos Masivos: MYYMMDD-NNN (ej: M260330-001)
            const yy = String(now.getFullYear()).slice(-2);
            const mm = String(now.getMonth() + 1).padStart(2, '0');
            const dd = String(now.getDate()).padStart(2, '0');
            const datePrefix = `M${yy}${mm}${dd}-`;
            
            setRecords(prev => {
                const newRecordsArr: InventoryRecord[] = [];
                let currentCounter = 1;

                // Encontrar el contador más alto existente para este prefijo de fecha
                const existingCodes = prev.map(r => r.Serial).filter(s => s && s.startsWith(datePrefix));
                if (existingCodes.length > 0) {
                    const counters = existingCodes.map(s => parseInt(s.split('-')[1], 10)).filter(n => !isNaN(n));
                    if (counters.length > 0) {
                        currentCounter = Math.max(...counters) + 1;
                    }
                }

                for (let i = 0; i < parsedQty; i++) {
                    const masivoCode = `${datePrefix}${String(currentCounter).padStart(3, '0')}`;
                    currentCounter++;

                    newRecordsArr.push({
                        FechaHora: formattedDate,
                        Lote: currentBatch,
                        Proveedor: activeProvider,
                        Tipo: finalTipo, // "MASIVO"
                        UPC: upcVal,
                        Nombre: matchedProduct?.NOMBRE || 'N/A',
                        SKU: matchedProduct?.SKU || 'N/A',
                        Serial: masivoCode,
                        Cantidad: 1,
                        Nota: note.trim(),
                        ID: uuidv4().substring(0, 8),
                        Moneda: currency,
                        CostoUnitario: parsedCost,
                        TasaCambio: currency === 'COP' ? parsedExRate : 1,
                        CostoTotalCOP: finalCostoTotalCOP,
                        Imagen: matchedProduct?.IMAGEN || ''
                    });
                }
                return [...newRecordsArr.reverse(), ...prev];
            });
        }

        showToast(`Agregado: UPC ${upcVal} (${parsedQty} uds)`, 'success');
        triggerFeedback('success');
        clearFields();
    };

    // ====== SMART SCAN FILTER ======
    // Prevents the TERA scanner from accidentally reading nearby barcodes into the wrong field.
    // Also filters out junk scans: WiFi IDs, Bluetooth MACs, URLs from QR codes, etc.

    const isJunkScan = (val: string): string | null => {
        // MAC addresses (WiFi ID, Bluetooth ID): XX:XX:XX:XX:XX:XX or XX-XX-XX-XX-XX-XX
        if (/^([0-9A-Fa-f]{2}[:\-]){5}[0-9A-Fa-f]{2}$/.test(val)) {
            return '🚫 WiFi/Bluetooth ID detectado — ignorado';
        }
        // URLs from QR codes
        if (/^https?:\/\//i.test(val) || /^www\./i.test(val)) {
            return '🚫 URL/QR detectado — ignorado';
        }
        // URI schemes (ftp://, tel:, mailto:, etc.)
        if (/^[a-z][a-z0-9+.-]*:\/\//i.test(val)) {
            return '🚫 Enlace detectado — ignorado';
        }
        // Very long garbage strings (>50 chars usually aren't valid barcodes or serials)
        if (val.length > 50) {
            return '🚫 Código demasiado largo — ignorado';
        }
        return null;
    };

    const isLikelyUPC = (val: string): boolean => {
        // UPCs are purely numeric, 8-13 digits
        return /^\d{8,13}$/.test(val);
    };

    const isLikelySerial = (val: string): boolean => {
        // Serials: start with a letter, OR are 15-digit IMEI, OR mixed alphanumeric (letters+digits)
        const isIMEI = /^\d{15}$/.test(val);
        const startsWithLetter = /^[A-Za-z]/.test(val);
        const isMixedAlphanumeric = /[A-Za-z]/.test(val) && /\d/.test(val); // e.g. Meta serial "4ABC123"
        return startsWithLetter || isIMEI || isMixedAlphanumeric;
    };

    const validateSmartScan = (field: string, value: string): { valid: boolean; message: string } => {
        const val = value.trim();
        if (!val) return { valid: true, message: '' };

        // ---- JUNK FILTER (applies to ALL fields) ----
        const junkMsg = isJunkScan(val);
        if (junkMsg) return { valid: false, message: junkMsg };

        if (field === 'upc') {
            if (productDB[val]) return { valid: true, message: '' };
            // Short codes (≤6 chars) are always valid in UPC — Family IDs, model codes, etc. (e.g. Z1KH)
            if (val.length <= 6) return { valid: true, message: '' };
            if (isLikelySerial(val) && !isLikelyUPC(val)) {
                return { 
                    valid: false, 
                    message: `⚠️ Eso parece un SERIAL, no un UPC. Escanea el código de barras del producto.`
                };
            }
            return { valid: true, message: '' };
        }

        if (field === 'serial') {
            if (isLikelyUPC(val) && !(/^\d{15}$/.test(val))) {
                return {
                    valid: false,
                    message: `⚠️ Eso parece un UPC (${val.length} dígitos), no un serial. Escanea el serial/IMEI del producto.`
                };
            }
            return { valid: true, message: '' };
        }

        return { valid: true, message: '' };
    };


    const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>, field: string) => {
        if (e.key === 'Escape') {
            e.preventDefault();
            setUpc("");
            setMatchedProduct(null);
            setKeepUpc(false);
            upcRef.current?.focus();
            return;
        }

        if (e.key === 'Enter') {
            e.preventDefault();

            // Smart Scan Filter: Validate before processing
            if (field === 'upc') {
                // Normalizar primero (guion ↔ comilla del lector) y validar/procesar con el código real
                const resolved = resolveUpc(upc);
                if (resolved !== upc.trim()) setUpc(resolved);
                const validation = validateSmartScan('upc', resolved);
                if (!validation.valid) {
                    showToast(validation.message, 'error');
                    triggerFeedback('error');
                    setUpc("");
                    upcRef.current?.focus();
                    return;
                }
                processUpcScan(resolved);
            }
            // Automatización Fase 8: Si escanea el serial, guarda inmediatamente y vuelve al UPC sin preguntar.
            else if (field === 'serial' && serial.trim()) {
                const validation = validateSmartScan('serial', serial);
                if (!validation.valid) {
                    showToast(validation.message, 'error');
                    triggerFeedback('error');
                    setSerial("");
                    serialRef.current?.focus();
                    return;
                }
                addRecord();
            }
            // Automatización Fase 8: En masivo, darle Enter a la cantidad guarda inmediatamente.
            else if (field === 'qty' && qty.trim()) addRecord();
            else if (field === 'note') addRecord();
            else if (field === 'modal_submit') handleSaveNewProduct();
        }
    };

    const formatMoney = (amount: number, currencyType: Currency) => {
        const safeAmount = Number(amount) || 0;
        const safeCurrency = currencyType || 'COP';
        if (safeAmount === 0) return '$0';
        try {
            return new Intl.NumberFormat('es-CO', { style: 'currency', currency: safeCurrency, minimumFractionDigits: 0 }).format(safeAmount);
        } catch (e) {
            return `$${safeAmount}`;
        }
    };

    const handleDeleteRecord = (id: string, e: React.MouseEvent) => {
        e.stopPropagation(); // Evitar que colapse la tarjeta al borrar
        setDeleteConfirm({ id, type: 'record' });
    };

    const confirmDelete = () => {
        if (deleteConfirm.type === 'record' && deleteConfirm.id) {
            setRecords((prev) => prev.filter(r => r.ID !== deleteConfirm.id));
            showToast("Registro eliminado", 'success');
            upcRef.current?.focus();
        } else if (deleteConfirm.type === 'session') {
            setRecords([]);
            clearFields();
            localStorage.removeItem('scanner_backup');
            showToast("Sesión vaciada — todos los productos eliminados", 'success');
            upcRef.current?.focus();
        }
        setDeleteConfirm({ id: null, type: 'record' });
    };

    const exportToExcel = (recordsToExport: InventoryRecord[], loteName: string, sessionProvider: string = "", showEmptySessionPrompt: boolean = true) => {
        if (recordsToExport.length === 0) return alert("No hay registros para exportar.");

        const exportMode = recordsToExport.length > 0 ? recordsToExport[0].Moneda : currency;

        const dataToExport = recordsToExport.map(r => {
            // Conversión de Fecha de YYYY-MM-DD HH:MM:SS a DD/MM/YYYY
            let fechaFormatted = r.FechaHora;
            try {
                const datePart = r.FechaHora.split(' ')[0];
                const [year, month, day] = datePart.split('-');
                if (year && month && day) {
                    fechaFormatted = `${day}/${month}/${year}`;
                }
            } catch (e) {
                // Keep original if parsing fails
            }

            const row: any = {
                "FECHA": fechaFormatted,
                "SERIALES": r.Serial || '',
                "UPC": r.UPC,
                "SKU": r.SKU,
                "NOMBRE": r.Nombre,
                "COSTO USD": r.CostoUnitario,
            };

            if (exportMode === 'COP') {
                row["CAMBIO"] = r.TasaCambio;
                row["COSTO TOTAL COP"] = r.CostoTotalCOP;
            } else {
                row["COSTO TOTAL USD"] = r.CostoUnitario * r.Cantidad;
            }

            row["PROVEEDOR"] = sessionProvider || r.Proveedor;
            row["IMAGEN"] = r.Imagen || '';
            
            return row;
        }).sort((a, b) => {
            // Ordenar alfabéticamente por Nombre del Producto
            if (a.NOMBRE < b.NOMBRE) return -1;
            if (a.NOMBRE > b.NOMBRE) return 1;

            // Si el nombre es igual, mantener orden subyacente
            return 0;
        });

        const worksheet = XLSX.utils.json_to_sheet(dataToExport);

        const headerKeys = dataToExport.length > 0 ? Object.keys(dataToExport[0]) : [];
        const colWidths = headerKeys.map(k => {
            if (k === 'FECHA') return { wch: 15 };
            if (k === 'SERIALES') return { wch: 25 };
            if (k === 'UPC') return { wch: 20 };
            if (k === 'SKU') return { wch: 15 };
            if (k === 'NOMBRE') return { wch: 45 };
            if (k === 'COSTO USD') return { wch: 15 };
            if (k === 'CAMBIO') return { wch: 10 };
            if (k === 'COSTO TOTAL COP') return { wch: 20 };
            if (k === 'COSTO TOTAL USD') return { wch: 20 };
            if (k === 'PROVEEDOR') return { wch: 25 };
            if (k === 'IMAGEN') return { wch: 60 };
            return { wch: 15 };
        });
        worksheet['!cols'] = colWidths;

        const workbook = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(workbook, worksheet, "Ingresos");

        // === HOJA 2: RESUMEN (agrupado por producto) ===
        const summaryMap: Record<string, { SKU: string; NOMBRE: string; UNIDADES: number; COSTO: number; CAMBIO: number; COSTO_TOTAL_COP: number }> = {};

        recordsToExport.forEach(r => {
            const key = r.UPC;
            if (!summaryMap[key]) {
                summaryMap[key] = {
                    SKU: r.SKU || 'N/A',
                    NOMBRE: r.Nombre || 'N/A',
                    UNIDADES: 0,
                    COSTO: 0,
                    CAMBIO: 1,
                    COSTO_TOTAL_COP: 0
                };
            }
            summaryMap[key].UNIDADES += r.Cantidad;
            
            if (exportMode === 'COP') {
                summaryMap[key].COSTO_TOTAL_COP += r.CostoTotalCOP;
            }
            // Usar el costo más reciente (último escaneado)
            if (r.CostoUnitario > 0) {
                summaryMap[key].COSTO = r.CostoUnitario;
                summaryMap[key].CAMBIO = r.TasaCambio;
            }
        });

        // Fecha del lote (DD/MM/YYYY)
        const now = new Date();
        const summaryFecha = `${String(now.getDate()).padStart(2, '0')}/${String(now.getMonth() + 1).padStart(2, '0')}/${now.getFullYear()}`;

        const summaryData = Object.values(summaryMap)
            .sort((a, b) => a.NOMBRE.localeCompare(b.NOMBRE))
            .map(item => {
                const totalUSD = item.UNIDADES * item.COSTO;
                
                const row: any = {
                    "FECHA": summaryFecha,
                    "SKU": item.SKU,
                    "NOMBRE": item.NOMBRE,
                    "UNIDADES": item.UNIDADES,
                    "COSTO USD": item.COSTO,
                };
                
                if (exportMode === 'COP') {
                    row["CAMBIO"] = item.CAMBIO;
                    row["TOTAL USD"] = Math.round(totalUSD * 100) / 100;
                    row["TOTAL COP"] = item.COSTO_TOTAL_COP;
                } else {
                    row["TOTAL USD"] = Math.round(totalUSD * 100) / 100;
                }
                return row;
            });

        // Fila de totales
        const totalUnidades = summaryData.reduce((acc, r) => acc + r.UNIDADES, 0);
        const totalUSD = summaryData.reduce((acc, r) => acc + (r["TOTAL USD"] || 0), 0);
        const totalCOP = summaryData.reduce((acc, r) => acc + (r["TOTAL COP"] || 0), 0);
        
        const totalRow: any = {
            "FECHA": "",
            "SKU": "",
            "NOMBRE": "TOTAL",
            "UNIDADES": totalUnidades,
            "COSTO USD": "",
        };
        if (exportMode === 'COP') {
            totalRow["CAMBIO"] = "";
            totalRow["TOTAL USD"] = Math.round(totalUSD * 100) / 100;
            totalRow["TOTAL COP"] = totalCOP;
        } else {
            totalRow["TOTAL USD"] = Math.round(totalUSD * 100) / 100;
        }
        summaryData.push(totalRow);

        const summarySheet = XLSX.utils.json_to_sheet(summaryData);
        const summaryKeys = summaryData.length > 0 ? Object.keys(summaryData[0]) : [];
        summarySheet['!cols'] = summaryKeys.map(k => {
            if (k === 'FECHA') return { wch: 15 };
            if (k === 'SKU') return { wch: 20 };
            if (k === 'NOMBRE') return { wch: 45 };
            if (k === 'UNIDADES') return { wch: 12 };
            if (k === 'COSTO USD') return { wch: 12 };
            if (k === 'CAMBIO') return { wch: 10 };
            if (k === 'TOTAL USD') return { wch: 15 };
            if (k === 'TOTAL COP') return { wch: 18 };
            return { wch: 15 };
        });
        XLSX.utils.book_append_sheet(workbook, summarySheet, "Resumen");

        const safeLoteName = loteName.replace(/[^a-z0-9]/gi, '_').toLowerCase();
        const fileName = `ingreso_${safeLoteName}_${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.xlsx`;
        XLSX.writeFile(workbook, fileName);

        showToast("✅ Exportación exitosa");

        if (showEmptySessionPrompt) {
            setTimeout(() => {
                if (confirm("¿Deseas vaciar la sesión actual ahora que has exportado los datos con éxito?")) setRecords([]);
                upcRef.current?.focus();
            }, 500);
        }
    };

    const saveCurrentSessionToHistory = async () => {
        if (records.length === 0) return;

        // Calcular los totales de la sesión actual
        const currentTotalUnidades = records.reduce((acc, curr) => acc + curr.Cantidad, 0);
        const currentCostoTotalCOP = records.reduce((acc, curr) => acc + curr.CostoTotalCOP, 0);

        // Reuse original session ID if re-saving a reopened session
        const newSessionId = editingSessionId || Date.now().toString();

        const newSessionPayload = {
            id: newSessionId,
            date: new Date().toLocaleString('es-CO'),
            batchName: batchName || nextLoteNumber(savedSessions),
            proveedor: proveedor,
            totalItems: currentTotalUnidades,
            totalCop: currentCostoTotalCOP,
            records: records
        };

        try {
            showToast("Guardando sesión en la nube, por favor espera...", "info");
            const res = await fetch('/api/sessions', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(newSessionPayload)
            });
            const data = await res.json();

            if (data.success) {
                // Sincronizar UI localmente
                const formattedNewSession: HistorySession = {
                    id: newSessionId,
                    fecha: newSessionPayload.date,
                    lote: newSessionPayload.batchName,
                    proveedor: newSessionPayload.proveedor,
                    totalRecords: records.length,
                    totalUnidades: currentTotalUnidades,
                    costoTotalCOP: currentCostoTotalCOP,
                    monedaBase: currency,
                    records: [...records]
                };

                // Remove old version if re-saving, then add updated
                setSavedSessions(prev => [formattedNewSession, ...prev.filter(s => s.id !== newSessionId)]);
                setRecords([]); // Vaciamos la sesión activa localmente solo si guardó con éxito en la nube
                setEditingSessionId(null); // Reset editing state
                setBatchName(nextLoteNumber([formattedNewSession, ...savedSessions])); // Siguiente consecutivo del día para el próximo lote
                setMetaTotal(null); setMetaItems({}); setMetaText(''); setMetaTotalInput(''); // La meta era de este ingreso; se limpia al guardarlo
                localStorage.removeItem('scanner_backup'); // Limpiamos backup local
                navigateTo('HISTORY');
                showToast(editingSessionId ? "Sesión actualizada en Neon DB" : "Sesión Guardada permanentemente en Neon DB", "success");

                // Sync product LastCost to the cloud for future sessions
                const costUpdates: { UPC: string; LastCost: number }[] = [];
                const seenUpcs = new Set<string>();
                for (const r of records) {
                    if (!seenUpcs.has(r.UPC) && r.CostoUnitario > 0) {
                        seenUpcs.add(r.UPC);
                        costUpdates.push({ UPC: r.UPC, LastCost: r.CostoUnitario });
                    }
                }
                if (costUpdates.length > 0) {
                    // Fire-and-forget: update each product's lastCost
                    for (const update of costUpdates) {
                        const existingProd = productDB[update.UPC];
                        if (existingProd) {
                            fetch('/api/products', {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({ ...existingProd, LastCost: update.LastCost })
                            }).catch(() => {});
                        }
                    }
                }
            } else {
                showToast("Error al guardar la sesión: " + data.error, "error");
            }
        } catch (error) {
            console.error("Error guardando sesión en Neon:", error);
            showToast("Error de red. Tus registros están a salvo en local.", "error");
        }
    };

    const loadSessionForEditing = async (session: HistorySession) => {
        if (records.length > 0) {
            if (!confirm("Tienes una sesión activa en progreso. Si abres otra, esta sesión será reemplazada temporalmente y pausada. ¿Continuar?")) {
                showToast("Reapertura cancelada: conservas tu sesión activa.", 'info');
                return;
            }
        }

        // Pedir la versión FRESCA al servidor en este momento: si el ingreso se guardó
        // desde otro dispositivo, la copia local puede estar vieja o incompleta.
        let target = session;
        const fresh = await refreshSessions();
        const freshMatch = fresh?.find(s => s.id === session.id);
        if (freshMatch) target = freshMatch;

        if (!target.records || target.records.length === 0) {
            showToast("No se pudieron descargar los registros de este ingreso. Verifica tu conexión y vuelve a intentar.", 'error');
            return;
        }

        setRecords(target.records);
        setBatchName(target.lote);
        setProveedor(target.proveedor || '');
        setCurrency(target.monedaBase);
        // Restaurar la TRM guardada en los registros para no pisarla con la global por defecto.
        // En sesiones COP la tasa vive en cada registro; tomamos la de un registro representativo.
        const sessionTrm = target.records.find(r => r.TasaCambio > 1)?.TasaCambio;
        if (sessionTrm) setExchangeRate(String(sessionTrm));
        setEditingSessionId(target.id); // Track original ID for re-save
        navigateTo('SCANNER');

        showToast(`Sesión reabierta para edición: ${target.lote} (${target.records.length} registros)`, "info");
    };

    const deleteHistorySession = (id: string, e: React.MouseEvent) => {
        e.stopPropagation();
        if (confirm("¿Estás seguro de eliminar este registro histórico permanentemente? No se podrá recuperar.")) {
            setSavedSessions(prev => prev.filter(s => s.id !== id));
            showToast("Registro Histórico eliminado.", "info");
        }
    };

    const toggleGroup = (upcKey: string) => {
        setExpandedGroups((prev) => ({
            ...prev,
            [upcKey]: !prev[upcKey]
        }));
    };

    const handleUpdateUpcCost = (upc: string, unitCostValue: string) => {
        const unitCostNum = parseFloat(unitCostValue);
        const finalUnitCost = isNaN(unitCostNum) ? 0 : unitCostNum;

        setRecords(prev => prev.map(r => {
            if (r.UPC === upc) {
                const itemTotalCost = r.Cantidad * finalUnitCost;
                // COP mode: multiply by TRM. USD mode: raw value.
                const finalCostoTotalCOP = r.Moneda === 'COP' ? (itemTotalCost * r.TasaCambio) : itemTotalCost;

                return {
                    ...r,
                    CostoUnitario: isNaN(unitCostNum) ? ("" as any) : finalUnitCost,
                    CostoTotalCOP: finalCostoTotalCOP
                };
            }
            return r;
        }));
        // Note: LastCost in productDB is NOT updated here on purpose.
        // It only updates when the session is saved to the cloud (saveSessionToCloud),
        // so the "Último" indicator always shows the PREVIOUS session's cost for comparison.
    };

    // --------------------------------------------------------------------
    // COMPUTE GROUPS LOGIC
    // --------------------------------------------------------------------
    const groupedRecords = React.useMemo(() => {
        const groupsMap: Record<string, ProductGroup> = {};

        // records viene ordenado LIFO (último escaneado índice 0)
        // Iteramos en reverso (el más viejo primero) para que array de Records quede cronológico natural
        [...records].reverse().forEach(record => {
            const groupKey = record.UPC;
            if (!groupsMap[groupKey]) {
                groupsMap[groupKey] = {
                    UPC: groupKey,
                    Nombre: record.Nombre,
                    SKU: record.SKU,
                    Records: [],
                    TotalUnidades: 0,
                    CostoAcumuladoCOP: 0,
                    Imagen: productDB[groupKey]?.IMAGEN || '',
                    IsExpanded: false
                };
            }
            groupsMap[groupKey].Records.push(record);
            groupsMap[groupKey].TotalUnidades += Number(record.Cantidad) || 0;
            groupsMap[groupKey].CostoAcumuladoCOP += Number(record.CostoTotalCOP) || 0;
        });

        // Convertimos el map a Array y ordenamos para que el grupo con el registro MÁS RECIENTE quede de primero
        return Object.values(groupsMap).sort((a, b) => {
            const lastRecordA = a.Records[a.Records.length - 1];
            const lastRecordB = b.Records[b.Records.length - 1];
            const timeA = new Date(lastRecordA.FechaHora.replace(' ', 'T')).getTime();
            const timeB = new Date(lastRecordB.FechaHora.replace(' ', 'T')).getTime();
            return timeB - timeA;
        });
    }, [records, productDB]);


    const inputClass = "w-full bg-field border border-line rounded-xl px-4 py-3 outline-none focus:ring-2 focus:ring-brand-blue focus:bg-white transition-all text-ink placeholder-faint font-medium";
    const labelClass = "block text-xs font-bold uppercase tracking-wider mb-2 text-muted";

    // Contadores Globales Financieros
    const totalUnits = records.reduce((acc, current) => acc + current.Cantidad, 0);
    const globalTotalCOP = records.reduce((acc, current) => acc + current.CostoTotalCOP, 0);

    // ====== Modo "ponerle costos": grupos que aún no tienen costo ======
    const gruposSinCosto = groupedRecords.filter(g => !(Number(g.Records[0]?.CostoUnitario) > 0));
    const saltarAlSiguienteSinCosto = () => {
        const target = groupedRecords.findIndex(g => !(Number(g.Records[0]?.CostoUnitario) > 0));
        if (target === -1) return;
        setExpandedGroups(prev => ({ ...prev, [groupedRecords[target].UPC]: true }));
        setTimeout(() => {
            const el = document.querySelector(`[data-cost-index="${target}"]`) as HTMLInputElement | null;
            if (el) { el.scrollIntoView({ behavior: 'smooth', block: 'center' }); el.focus(); el.select(); }
        }, 120);
    };

    // ====== Cruce de mercancía (meta del ingreso) — informativo ======
    const escaneadoPorUpc: Record<string, number> = {};
    records.forEach(r => { escaneadoPorUpc[r.UPC] = (escaneadoPorUpc[r.UPC] || 0) + (r.Cantidad || 0); });
    const cruceRows = Object.entries(metaItems)
        .map(([u, esperado]) => ({ upc: u, esperado, escaneado: escaneadoPorUpc[u] || 0, nombre: productDB[u]?.NOMBRE || u }))
        .sort((a, b) => (a.escaneado >= a.esperado ? 1 : 0) - (b.escaneado >= b.esperado ? 1 : 0));
    const noEsperados = Object.keys(metaItems).length > 0 ? Object.keys(escaneadoPorUpc).filter(u => !(u in metaItems)) : [];
    const cruceCompletos = cruceRows.filter(r => r.escaneado >= r.esperado).length;

    // ====== Aplicar / quitar la meta del ingreso (usada por el modal y la vista Cruce) ======
    const aplicarMeta = () => {
        const items: Record<string, number> = {};
        metaText.split(/\n+/).forEach(line => {
            const t = line.trim();
            if (!t) return;
            const m = t.match(/^(\S+?)[\s,;\t]+(\d{1,6})$/);
            if (m) items[m[1]] = (items[m[1]] || 0) + parseInt(m[2], 10);
            else if (/^\S+$/.test(t)) items[t] = (items[t] || 0) + 1;
        });
        const itemsTotal = Object.values(items).reduce((a, b) => a + b, 0);
        const total = parseInt(metaTotalInput, 10);
        setMetaItems(items);
        setMetaTotal(!isNaN(total) && total > 0 ? total : (itemsTotal > 0 ? itemsTotal : null));
        setShowMetaModal(false);
        showToast(itemsTotal > 0 ? `Meta configurada: ${Object.keys(items).length} productos, ${itemsTotal} unidades esperadas.` : 'Meta de unidades configurada.', 'success');
    };
    const quitarMeta = () => {
        setMetaTotal(null); setMetaItems({}); setMetaText(''); setMetaTotalInput('');
        setShowMetaModal(false);
        showToast('Meta del ingreso eliminada.', 'info');
    };

    // ====== Alerta de costo atípico (±15% vs. el último costo guardado) ======
    const checkCostoAtipico = (upc: string) => {
        const reg = records.find(r => r.UPC === upc);
        const costo = Number(reg?.CostoUnitario) || 0;
        const last = productDB[upc]?.LastCost || 0;
        if (costo <= 0 || last <= 0) return;
        const pct = ((costo - last) / last) * 100;
        if (Math.abs(pct) < 15) return;
        const lastAtRaw = productDB[upc]?.LastCostAt;
        const f = lastAtRaw ? new Date(lastAtRaw) : null;
        const ftxt = f && !isNaN(f.getTime()) ? ` (${String(f.getDate()).padStart(2, '0')}/${String(f.getMonth() + 1).padStart(2, '0')}/${f.getFullYear()})` : '';
        showToast(`⚠️ Costo atípico: digitaste USD $${costo} y la última vez${ftxt} fue USD $${last} (${pct > 0 ? '+' : ''}${pct.toFixed(0)}%). Verifica.`, 'error');
        if (isAudioEnabled) playBeep('warning');
    };

    // ================= ESTADÍSTICAS (calculadas de las sesiones guardadas) =================
    const stats = (() => {
        const copSessions = savedSessions.filter(s => s.monedaBase === 'COP');
        const usdSessions = savedSessions.filter(s => s.monedaBase !== 'COP');

        const totalCop = copSessions.reduce((a, s) => a + (s.costoTotalCOP || 0), 0);
        const totalUsd = usdSessions.reduce((a, s) => a + (s.costoTotalCOP || 0), 0); // en sesiones USD ese campo guarda dólares
        const totalUnidades = savedSessions.reduce((a, s) => a + (s.totalUnidades || 0), 0);
        const unidadesCop = copSessions.reduce((a, s) => a + (s.totalUnidades || 0), 0);
        const facturadas = savedSessions.filter(s => s.holdedInvoiceNum).length;

        const proveedores = new Set(savedSessions.map(s => (s.proveedor || '').trim()).filter(Boolean));

        // Agrupaciones por registro (solo montos COP de sesiones COP para no mezclar monedas)
        const porProducto = new Map<string, { nombre: string; sku: string; unidades: number; cop: number }>();
        const porProveedor = new Map<string, { sesiones: Set<string>; unidades: number; cop: number }>();
        const porCategoria = new Map<string, { unidades: number; cop: number }>();

        savedSessions.forEach(s => {
            const esCop = s.monedaBase === 'COP';
            const provName = (s.proveedor || 'Sin proveedor').trim() || 'Sin proveedor';
            const prov = porProveedor.get(provName) || { sesiones: new Set<string>(), unidades: 0, cop: 0 };
            prov.sesiones.add(s.id);
            (s.records || []).forEach(r => {
                const copVal = esCop ? (r.CostoTotalCOP || 0) : 0;
                prov.unidades += r.Cantidad || 0;
                prov.cop += copVal;

                const p = porProducto.get(r.UPC) || { nombre: r.Nombre, sku: r.SKU || '', unidades: 0, cop: 0 };
                p.unidades += r.Cantidad || 0;
                p.cop += copVal;
                if (!p.nombre && r.Nombre) p.nombre = r.Nombre;
                porProducto.set(r.UPC, p);

                const catName = (productDB[r.UPC]?.CATEGORIA || 'Sin categoría').trim() || 'Sin categoría';
                const cat = porCategoria.get(catName) || { unidades: 0, cop: 0 };
                cat.unidades += r.Cantidad || 0;
                cat.cop += copVal;
                porCategoria.set(catName, cat);
            });
            porProveedor.set(provName, prov);
        });

        const topProductos = Array.from(porProducto.entries())
            .map(([upc, p]) => ({ upc, ...p }))
            .sort((a, b) => b.cop - a.cop || b.unidades - a.unidades)
            .slice(0, 10);
        const topProveedores = Array.from(porProveedor.entries())
            .map(([nombre, p]) => ({ nombre, sesiones: p.sesiones.size, unidades: p.unidades, cop: p.cop }))
            .sort((a, b) => b.cop - a.cop || b.unidades - a.unidades)
            .slice(0, 8);
        const topCategorias = Array.from(porCategoria.entries())
            .map(([nombre, c]) => ({ nombre, ...c }))
            .sort((a, b) => b.cop - a.cop || b.unidades - a.unidades)
            .slice(0, 8);

        return {
            totalCop, totalUsd, totalUnidades, facturadas,
            numSesiones: savedSessions.length,
            numProductos: Object.keys(productDB).length,
            numProveedores: proveedores.size,
            costoPromedioUnidad: unidadesCop > 0 ? totalCop / unidadesCop : 0,
            topProductos, topProveedores, topCategorias,
            maxProductoCop: Math.max(1, ...topProductos.map(p => p.cop)),
            ultimosIngresos: savedSessions.slice(0, 6),
        };
    })();

    if (!isClient) return null;

    return (
        <div className="h-[100dvh] flex flex-col font-sans bg-page text-ink transition-colors duration-300">
            {/* Oculto: Input para archivos CSV */}
            <input type="file" accept=".csv" className="hidden" ref={fileInputRef} onChange={handleFileUpload} />

            {/* Confirmation Modal */}
            {deleteConfirm.id && (
                <div className="fixed inset-0 bg-ink/50 backdrop-blur-sm flex items-center justify-center z-[100] animate-in fade-in duration-200" onClick={() => setDeleteConfirm({ id: null, type: 'record' })}>
                    <div className="glass-strong rounded-3xl w-[400px] overflow-hidden" onClick={e => e.stopPropagation()}>
                        <div className="p-6 text-center">
                            <div className="w-16 h-16 rounded-full bg-red-500/10 flex items-center justify-center mx-auto mb-4 border border-red-500/20">
                                <AlertTriangle className="text-red-500" size={32} />
                            </div>
                            <h3 className="text-xl font-black text-ink uppercase tracking-wider mb-2">¿Confirmar Acción?</h3>
                            <p className="text-muted font-bold mb-8">
                                {deleteConfirm.type === 'record' ? '¿Estás completamente seguro de borrar esta entrada?' : '¿Deseas vaciar toda la sesión actual y todos sus registros no guardados?'}
                            </p>
                            <div className="flex gap-4">
                                <button onClick={() => setDeleteConfirm({ id: null, type: 'record' })} className="flex-1 py-3 px-4 rounded-xl font-bold bg-field hover:bg-line text-ink-soft transition-colors">
                                    CANCELAR
                                </button>
                                <button onClick={confirmDelete} className="flex-1 py-3 px-4 rounded-xl font-bold bg-red-600 hover:bg-red-500 text-white shadow-[0_0_15px_rgba(220,38,38,0.3)] transition-all">
                                    ELIMINAR
                                </button>
                            </div>
                        </div>
                    </div>
                </div>
            )}

            {/* Toasts */}
            <div className="fixed top-6 left-1/2 transform -translate-x-1/2 z-[100] flex flex-col items-center gap-3 pointer-events-none">
                {toasts.map((toast) => (
                    <div key={toast.id} className={`flex items-center gap-3 px-6 py-4 rounded-2xl shadow-2xl text-white font-semibold tracking-wide transition-all transform animate-in zoom-in duration-200 ${toast.type === 'success' ? 'bg-[#2E7D32]/95 backdrop-blur-md border border-[#2E7D32]' : toast.type === 'error' ? 'bg-[#C62828]/95 backdrop-blur-md border border-[#C62828]' : 'bg-[#F9A825]/95 backdrop-blur-md border border-[#F9A825] !text-ink'}`}>
                        {toast.type === 'success' ? <CheckCircle size={22} className="opacity-90" /> : toast.type === 'error' ? <AlertTriangle size={22} className="opacity-90" /> : <Database size={22} className="opacity-90" />}
                        {toast.message}
                    </div>
                ))}
            </div>

            {/* Modal: Agregar Producto Nuevo */}
            {showNewProductModal && (
                <div className="fixed left-0 top-0 z-50 flex h-[100dvh] w-[100dvw] items-center justify-center p-4 bg-ink/40 backdrop-blur-sm animate-in fade-in duration-200">
                    <div className="glass-strong rounded-2xl w-full min-w-0 max-w-2xl max-h-[90dvh] overflow-y-auto animate-in zoom-in-95 duration-200">
                        <div className="px-6 py-4 border-b border-line flex justify-between items-center bg-brand-blue text-white">
                            <div className="flex items-center gap-2"><AlertTriangle size={20} className="text-amber-300" /><h3 className="font-bold text-lg tracking-wide">UPC No Registrado</h3></div>
                            <button onClick={() => { setShowNewProductModal(false); upcRef.current?.select(); }} className="text-white/60 hover:text-white transition-colors"><X size={24} /></button>
                        </div>
                        <div className="p-6 flex flex-col gap-4">
                            <p className="text-sm text-muted mb-2">Ingresa los datos para que el sistema aprenda este código.</p>
                            <div><label className={labelClass}>UPC</label><input type="text" value={newProductForm.UPC} disabled className={`${inputClass} bg-field cursor-not-allowed`} /></div>

                            <ProductNameField inputRef={modalNameRef} names={productNames} value={newProductForm.NOMBRE}
                                onChange={name => setNewProductForm(prev => ({ ...prev, NOMBRE: name, SKU: generateSKU(name, newProductCondicion) }))}
                                onKeyDown={e => handleKeyDown(e, 'modal_submit')} inputClass={inputClass} labelClass={labelClass}
                            />

                            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                                <div className="md:col-span-2">
                                    <label className={labelClass}>Condición del producto</label>
                                    <div className="flex gap-2">
                                        {([['N', 'Nuevo'], ['O', 'Open Box'], ['U', 'Usado']] as [Condicion, string][]).map(([c, label]) => (
                                            <button key={c} type="button"
                                                onClick={() => { setNewProductCondicion(c); setNewProductForm(prev => ({ ...prev, SKU: generateSKU(prev.NOMBRE, c) })); }}
                                                className={`flex-1 py-2.5 rounded-xl text-xs font-black uppercase tracking-wider border transition-colors ${newProductCondicion === c ? (c === 'N' ? 'bg-brand-green text-ink border-brand-green' : c === 'O' ? 'bg-amber-500 text-ink border-amber-500' : 'bg-brand-blue text-white border-brand-blue') : 'bg-field text-muted border-line hover:bg-line'}`}
                                            >{label}</button>
                                        ))}
                                    </div>
                                </div>
                                <div><label className={labelClass}>Referencia / Auto SKU</label><input type="text" value={newProductForm.SKU} onChange={e => setNewProductForm({ ...newProductForm, SKU: e.target.value })} onKeyDown={e => handleKeyDown(e, 'modal_submit')} className={`${inputClass} font-mono text-sm tracking-widest text-brand-blue uppercase`} placeholder="Generado Aut..." /></div>
                                <div>
                                    <label className={labelClass}>Categoría</label>
                                    <select
                                        value={newProductForm.CATEGORIA}
                                        onChange={e => {
                                            if (e.target.value === '__nueva__') {
                                                const nombre = prompt('Nombre de la nueva categoría:');
                                                const limpio = (nombre || '').trim().toUpperCase();
                                                if (limpio) {
                                                    setCategoriasList(prev => Array.from(new Set([...prev, limpio])).sort());
                                                    setNewProductForm(prev => ({ ...prev, CATEGORIA: limpio }));
                                                }
                                            } else {
                                                setNewProductForm(prev => ({ ...prev, CATEGORIA: e.target.value }));
                                            }
                                        }}
                                        className={`${inputClass} cursor-pointer`}
                                    >
                                        <option value="">Sin categoría</option>
                                        {categoriasDisponibles.map(cat => (
                                            <option key={cat} value={cat}>{cat}</option>
                                        ))}
                                        <option value="__nueva__">➕ Crear nueva categoría...</option>
                                    </select>
                                </div>
                                <div className="flex flex-col">
                                    {editingPhoto && <div className="mb-3 rounded-xl border border-line p-3 text-sm">
    <button type="button" disabled={photoBusy} className="font-bold underline" onClick={()=>syncPhoto(false)}>
        {photoBusy?'Consultando…':'Ver foto publicada y revisar sincronización'}
    </button>
    <div role="status" className="mt-1">{photoPanel?.message}</div>
    {photoPanel?.published && <a className="block underline" href={photoPanel.published} target="_blank" rel="noreferrer">Abrir foto de Lista en Vivo</a>}
    {photoPanel?.rows && <>
        {!photoPanel.published && <p>Sin foto pública única para este nombre.</p>}
        <p>Se actualizará solo la foto en Ingresados, Holded y las siguientes filas de PRODUCTOS.</p>
        {photoPanel.rows.map(r=><span className="mr-3" key={r.row}>Fila {r.row} {/^https?:\/\//i.test(r.previous) && <a className="underline" href={r.previous} target="_blank" rel="noreferrer">Ver actual</a>}</span>)}
        <p>Usa una URL nueva para evitar que se conserve la miniatura anterior.</p>
        <button type="button" disabled={photoBusy||!newProductForm.IMAGEN.trim()} onClick={()=>syncPhoto(true)} className="mt-2 rounded-lg bg-brand-green text-ink p-2 font-bold">Confirmar y sincronizar foto</button>
    </>}
</div>}
                                    <label className={labelClass}>URL de Imagen</label>
                                    <div className="flex gap-2 relative items-center">
                                        {newProductForm.IMAGEN && (
                                            <div className="w-12 h-12 flex-shrink-0 bg-white rounded-lg border border-line overflow-hidden flex items-center justify-center p-1 shadow-inner">
                                                <img src={newProductForm.IMAGEN} alt="Preview" className="max-w-full max-h-full object-contain" onError={(e) => { (e.target as HTMLImageElement).style.display = 'none'; }} />
                                            </div>
                                        )}
                                        <input type="text" value={newProductForm.IMAGEN} onChange={e => setNewProductForm({ ...newProductForm, IMAGEN: e.target.value })} onKeyDown={e => handleKeyDown(e, 'modal_submit')} className={`${inputClass} flex-1`} placeholder="https://..." />

                                        <button
                                            onClick={(e) => {
                                                e.preventDefault();
                                                if (!newProductForm.NOMBRE) {
                                                    showToast("Escribe un nombre primero", "error");
                                                    return;
                                                }
                                                const query = encodeURIComponent(newProductForm.NOMBRE);
                                                window.open(`https://www.google.com/search?tbm=isch&q=${query}`, '_blank');
                                            }}
                                            className="bg-brand-blue hover:bg-brand-blue/80 text-white px-3 py-3 flex items-center justify-center rounded-xl transition-colors tooltip-trigger shrink-0"
                                            title="Buscar en Google Imágenes"
                                        >
                                            <ImageIcon size={18} />
                                        </button>

                                        <button
                                            onClick={async (e) => {
                                                e.preventDefault();
                                                try {
                                                    const text = await navigator.clipboard.readText();
                                                    if (text && text.startsWith('http')) {
                                                        setNewProductForm(prev => ({ ...prev, IMAGEN: text }));
                                                        showToast("URL pegada", "success");
                                                    } else {
                                                        showToast("No hay una URL válida en el portapapeles", "error");
                                                    }
                                                } catch (err) {
                                                    showToast("Error al leer portapapeles", "error");
                                                }
                                            }}
                                            className="bg-field border border-line hover:bg-ink/10 text-muted px-3 py-3 flex items-center justify-center rounded-xl transition-colors tooltip-trigger shrink-0"
                                            title="Pegar URL directamente"
                                        >
                                            <FileDown size={18} />
                                        </button>
                                    </div>
                                </div>
                            </div>
                        </div>
                        <div className="p-4 bg-field flex justify-end gap-3 border-t"><button onClick={() => { setShowNewProductModal(false); upcRef.current?.select(); }} className="px-5 py-2 font-bold text-faint">Cancelar</button><button onClick={handleSaveNewProduct} className="flex gap-2 px-6 py-2 bg-brand-green hover:bg-brand-green-bright text-ink font-black rounded-lg"><PlusCircle size={18} /> {photoBusy?"Procesando…":changedPhoto?(photoPanel?.version?"Confirmar foto":"Revisar foto"):"Guardar"}</button></div>
                    </div>
                </div>
            )}

            {/* Modal: Configurar URL de Google Sheets */}
            {showSheetsUrlModal && (
                <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-ink/45 backdrop-blur-sm animate-in fade-in duration-200" onClick={() => setShowSheetsUrlModal(false)}>
                    <div className="glass-strong rounded-3xl w-[520px] overflow-hidden animate-in zoom-in-95 duration-200" onClick={e => e.stopPropagation()}>
                        {/* Header */}
                        <div className="px-6 py-4 border-b border-line flex items-center gap-3 bg-gradient-to-r from-brand-green/15 to-transparent">
                            <div className="w-10 h-10 rounded-xl bg-brand-green/10 border border-brand-green/30 flex items-center justify-center">
                                <Link2 size={20} className="text-brand-green-ink" />
                            </div>
                            <div className="flex-1">
                                <h3 className="font-black text-ink text-sm uppercase tracking-wider">Base de Datos</h3>
                                <p className="text-[10px] text-muted font-bold tracking-widest uppercase">Google Sheets — Configuración Personal</p>
                            </div>
                            <button onClick={() => setShowSheetsUrlModal(false)} className="text-faint hover:text-ink transition-colors">                                <X size={20} />
                            </button>
                        </div>

                        {/* Body */}
                        <div className="p-6 flex flex-col gap-5">
                            <p className="text-muted text-xs font-medium leading-relaxed">
                                Pega el link de tu Google Sheets que contiene el inventario. 
                                El sheet debe ser <span className="text-brand-green-ink font-bold">público</span> o compartido con acceso de lectura.
                                Cada usuario puede tener su propia base de datos independiente.
                            </p>

                            {/* Column Requirements */}
                            <div className="bg-field/60 border border-line rounded-xl p-4 flex flex-col gap-3">
                                <div className="flex items-center gap-2 mb-1">
                                    <Database size={14} className="text-brand-blue" />
                                    <span className="text-[10px] font-black uppercase tracking-widest text-muted">Estructura requerida</span>
                                </div>
                                
                                {/* Tab name */}
                                <div className="flex items-center gap-2 text-xs">
                                    <span className="text-muted font-bold">Pestaña (tab):</span>
                                    <span className="bg-brand-green/10 text-brand-green-ink px-2 py-0.5 rounded font-mono font-bold text-[11px] border border-brand-green/30">INVENTARIO</span>
                                </div>

                                {/* Required columns */}
                                <div className="flex flex-col gap-1.5">
                                    <span className="text-[9px] font-bold uppercase tracking-widest text-red-600/80">Columnas obligatorias</span>
                                    <div className="flex gap-2">
                                        <span className="bg-red-500/10 text-red-600 px-2.5 py-1 rounded-lg font-mono font-bold text-[11px] border border-red-500/15">UPC</span>
                                        <span className="text-faint self-center text-[10px]">o</span>
                                        <span className="bg-red-500/10 text-red-600 px-2.5 py-1 rounded-lg font-mono font-bold text-[11px] border border-red-500/15">BARCODE</span>
                                        <span className="bg-red-500/10 text-red-600 px-2.5 py-1 rounded-lg font-mono font-bold text-[11px] border border-red-500/15">NOMBRE</span>
                                    </div>
                                </div>

                                {/* Optional columns */}
                                <div className="flex flex-col gap-1.5">
                                    <span className="text-[9px] font-bold uppercase tracking-widest text-muted">Columnas opcionales</span>
                                    <div className="flex flex-wrap gap-1.5">
                                        {['SKU', 'STOCK', 'PRECIO', 'COSTO', 'COSTO TOTAL', 'MARGEN', 'CATEGORIA', 'IMAGEN', 'DIAS'].map(col => (
                                            <span key={col} className="bg-ink/5 text-muted px-2 py-0.5 rounded font-mono text-[10px] border border-line">{col}</span>
                                        ))}
                                    </div>
                                </div>
                            </div>

                            {/* URL Input */}
                            <div className="flex flex-col gap-2">
                                <label className="text-[10px] font-bold uppercase tracking-widest text-muted">URL del Spreadsheet</label>
                                <div className="flex gap-2">
                                    <div className="flex-1 relative">
                                        <input
                                            type="url"
                                            value={sheetsUrlInput}
                                            onChange={e => setSheetsUrlInput(e.target.value)}
                                            onKeyDown={e => {
                                                if (e.key === 'Enter') {
                                                    e.preventDefault();
                                                    document.getElementById('sheets-url-save-btn')?.click();
                                                }
                                            }}
                                            className="w-full bg-field border border-line rounded-xl px-4 py-3 outline-none focus:ring-2 focus:ring-brand-green/50 focus:border-brand-green/40 transition-all text-ink placeholder-faint font-mono text-xs"
                                            placeholder="https://docs.google.com/spreadsheets/d/..."
                                            autoFocus
                                        />
                                        {sheetsUrlInput && sheetsUrlInput.includes('docs.google.com/spreadsheets') && (
                                            <Check size={16} className="absolute right-3 top-1/2 -translate-y-1/2 text-brand-green-ink" />
                                        )}
                                    </div>
                                    <button
                                        onClick={async () => {
                                            try {
                                                const text = await navigator.clipboard.readText();
                                                if (text) {
                                                    setSheetsUrlInput(text);
                                                    showToast("URL pegada del portapapeles", "success");
                                                }
                                            } catch {
                                                showToast("No se pudo leer el portapapeles", "error");
                                            }
                                        }}
                                        className="px-3 py-3 bg-field border border-line hover:bg-ink/5 text-muted hover:text-ink rounded-xl transition-all"
                                        title="Pegar del portapapeles"
                                    >
                                        <ClipboardPaste size={16} />
                                    </button>
                                </div>
                            </div>

                            {/* Current status */}
                            {sheetsUrl && (
                                <div className="flex items-center gap-3 bg-brand-green/10 border border-brand-green/25 rounded-xl px-4 py-3">
                                    <div className="w-2 h-2 rounded-full bg-brand-green shrink-0" />
                                    <div className="flex-1 min-w-0">
                                        <p className="text-[10px] text-brand-green-ink/80 font-bold uppercase tracking-widest mb-0.5">Conectado actualmente</p>
                                        <p className="text-xs text-muted font-mono truncate">{sheetsUrl}</p>
                                    </div>
                                    <a href={sheetsUrl} target="_blank" rel="noopener noreferrer" className="text-faint hover:text-brand-green-ink transition-colors shrink-0">
                                        <ExternalLink size={14} />
                                    </a>
                                </div>
                            )}

                            {/* Validation hint */}
                            {sheetsUrlInput && !sheetsUrlInput.includes('docs.google.com/spreadsheets') && (
                                <div className="flex items-center gap-2 text-amber-600 text-[11px] font-bold">
                                    <AlertTriangle size={14} />
                                    <span>La URL debe ser de Google Sheets (docs.google.com/spreadsheets/...)</span>
                                </div>
                            )}
                        </div>

                        {/* Footer */}
                        <div className="px-6 py-4 bg-field/50 flex items-center justify-between gap-3 border-t border-line">
                            {sheetsUrl && (
                                <button
                                    onClick={async () => {
                                        if (!confirm('¿Desconectar Google Sheets? Los productos del Sheets ya no aparecerán en el catálogo.')) return;
                                        try {
                                            const res = await fetch('/api/user/sheets-url', {
                                                method: 'PUT',
                                                headers: { 'Content-Type': 'application/json' },
                                                body: JSON.stringify({ sheetsUrl: null })
                                            });
                                            const data = await res.json();
                                            if (data.success) {
                                                setSheetsUrl(null);
                                                setSheetsConnected(false);
                                                setSheetsProductCount(0);
                                                setShowSheetsUrlModal(false);
                                                showToast('Google Sheets desconectado', 'info');
                                            }
                                        } catch {
                                            showToast('Error al desconectar', 'error');
                                        }
                                    }}
                                    className="text-[10px] font-bold text-red-500/60 hover:text-red-600 uppercase tracking-widest transition-colors"
                                >
                                    Desconectar
                                </button>
                            )}
                            <div className="flex gap-3 ml-auto">
                                <button 
                                    onClick={() => setShowSheetsUrlModal(false)} 
                                    className="px-5 py-2.5 font-bold text-muted text-xs hover:text-ink transition-colors"
                                >
                                    Cancelar
                                </button>
                                <button
                                    id="sheets-url-save-btn"
                                    disabled={!sheetsUrlInput || !sheetsUrlInput.includes('docs.google.com/spreadsheets')}
                                    onClick={async () => {
                                        try {
                                            const res = await fetch('/api/user/sheets-url', {
                                                method: 'PUT',
                                                headers: { 'Content-Type': 'application/json' },
                                                body: JSON.stringify({ sheetsUrl: sheetsUrlInput })
                                            });
                                            const data = await res.json();
                                            if (data.success) {
                                                setSheetsUrl(data.sheetsUrl);
                                                setShowSheetsUrlModal(false);
                                                showToast('✅ URL de Google Sheets guardada. Sincronizando...', 'success');
                                                
                                                // Auto-sync after saving
                                                setSheetsSyncing(true);
                                                try {
                                                    const prodRes = await fetch('/api/products');
                                                    const prodData = await prodRes.json();
                                                    if (prodData.success && prodData.data) {
                                                        setProductDB(prodData.data);
                                                        setSheetsConnected(prodData.sheetsConnected === true);
                                                        if (prodData.sheetsConnected) {
                                                            setSheetsProductCount(Object.keys(prodData.data).length);
                                                            setSheetsLastSync(prodData.lastSheetsUpdate || new Date().toISOString());
                                                        }
                                                        showToast(`📊 Catálogo sincronizado: ${Object.keys(prodData.data).length} productos`, 'success');
                                                    }
                                                } catch {
                                                    showToast('URL guardada pero error al sincronizar', 'error');
                                                } finally {
                                                    setSheetsSyncing(false);
                                                }
                                            } else {
                                                showToast(data.error || 'Error al guardar la URL', 'error');
                                            }
                                        } catch {
                                            showToast('Error de conexión', 'error');
                                        }
                                    }}
                                    className="flex items-center gap-2 px-6 py-2.5 bg-brand-green hover:bg-brand-green-bright disabled:bg-line-strong disabled:text-muted text-ink font-black text-xs rounded-xl transition-all shadow-lg shadow-brand-green/20 disabled:shadow-none uppercase tracking-wider"
                                >
                                    <Check size={14} />
                                    Guardar y Sincronizar
                                </button>
                            </div>
                        </div>
                    </div>
                </div>
            )}

            {/* Modal: Meta del ingreso (cruce de mercancía) */}
            {showMetaModal && (
                <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-ink/45 backdrop-blur-sm animate-in fade-in duration-200" onClick={() => setShowMetaModal(false)}>
                    <div className="glass-strong rounded-3xl w-[560px] max-w-full overflow-hidden animate-in zoom-in-95 duration-200" onClick={e => e.stopPropagation()}>
                        <div className="px-6 py-4 border-b border-line flex items-center gap-3">
                            <div className="w-10 h-10 rounded-xl bg-brand-blue/10 border border-brand-blue/30 flex items-center justify-center">
                                <Target size={20} className="text-brand-blue" />
                            </div>
                            <div className="flex-1">
                                <h3 className="font-black text-ink text-sm uppercase tracking-wider">Meta del ingreso</h3>
                                <p className="text-[10px] text-muted font-bold tracking-widest uppercase">Cruce de mercancía — solo informa, no restringe</p>
                            </div>
                            <button onClick={() => setShowMetaModal(false)} className="text-faint hover:text-ink transition-colors"><X size={20} /></button>
                        </div>
                        <div className="p-6 flex flex-col gap-5">
                            <div>
                                <label className="block text-xs font-bold uppercase tracking-wider mb-2 text-muted">Total de unidades esperadas</label>
                                <input
                                    type="number"
                                    min="1"
                                    value={metaTotalInput}
                                    onChange={e => setMetaTotalInput(e.target.value)}
                                    className="w-full bg-field border border-line rounded-xl px-4 py-3 outline-none focus:ring-2 focus:ring-brand-blue focus:bg-white transition-all text-ink placeholder-faint font-tech text-xl"
                                    placeholder="Ej: 370"
                                />
                                <p className="text-[10px] text-faint mt-1.5">El contador azul mostrará el avance: 352 / 370.</p>
                            </div>
                            <div>
                                <label className="block text-xs font-bold uppercase tracking-wider mb-2 text-muted">Cruce por producto (opcional)</label>
                                <textarea
                                    value={metaText}
                                    onChange={e => setMetaText(e.target.value)}
                                    rows={6}
                                    className="w-full bg-field border border-line rounded-xl px-4 py-3 outline-none focus:ring-2 focus:ring-brand-blue focus:bg-white transition-all text-ink placeholder-faint font-mono text-xs"
                                    placeholder={"Pega la lista que te enviaron: un UPC por línea con su cantidad.\nEj:\n0810116380008 5\n195949573040 12\n(si no pones cantidad, cuenta 1)"}
                                />
                                <p className="text-[10px] text-faint mt-1.5">Verás en el panel derecho qué está completo, qué falta y qué llegó sin estar en la lista.</p>
                            </div>
                        </div>
                        <div className="p-4 bg-field flex justify-between gap-3 border-t border-line">
                            <button
                                onClick={quitarMeta}
                                className="px-4 py-2 font-bold text-red-600 hover:bg-red-500/10 rounded-lg text-xs uppercase tracking-wider transition-colors"
                            >
                                Quitar meta
                            </button>
                            <div className="flex gap-2">
                                <button onClick={() => setShowMetaModal(false)} className="px-5 py-2 font-bold text-faint hover:text-ink transition-colors">Cancelar</button>
                                <button
                                    onClick={aplicarMeta}
                                    className="flex gap-2 px-6 py-2 bg-brand-green hover:bg-brand-green-bright text-ink font-black rounded-lg items-center"
                                >
                                    <Target size={16} /> Aplicar meta
                                </button>
                            </div>
                        </div>
                    </div>
                </div>
            )}

            {/* Header Global (Dark Terminal UI) */}
            <header className="glass rounded-3xl mx-4 md:mx-6 2xl:mx-10 mt-4 px-6 lg:px-8 py-4 flex flex-wrap items-center justify-between z-10 transition-colors duration-300 gap-4">
                {/* Zona Izquierda: Identidad */}
                <div className="flex items-center gap-4 cursor-pointer" onClick={() => navigateTo('SCANNER')}>
                    <div className="flex items-center gap-3">
                        <div className="w-10 h-10 md:w-12 md:h-12 rounded-full overflow-hidden shadow-[0_0_18px_rgba(91,202,45,0.5)] flex-shrink-0">
                            {/* eslint-disable-next-line @next/next/no-img-element */}
                            <img src="/logo-mascot.png" alt="HACHEVERSO" className="w-full h-full object-cover" />
                        </div>
                        <div className="flex flex-col">
                            <h1 className="font-display text-xl md:text-2xl tracking-[0.1em] text-ink uppercase leading-none">INGRESADOS</h1>
                            <div className="flex items-center gap-2 mt-1.5">
                                <span className="text-[9px] font-black tracking-[0.18em] uppercase text-muted">by</span>
                                {/* eslint-disable-next-line @next/next/no-img-element */}
                                <img src="/logo-hacheverso.png" alt="HACHEVERSO" className="h-5 md:h-6 w-auto" />
                                <span className="text-[9px] md:text-[10px] font-black tracking-[0.18em] uppercase text-muted hidden md:inline-block ml-2">BODEGA ACTIVA</span>
                            </div>
                        </div>
                    </div>
                </div>

                {/* Zona Central: Contexto del Lote */}
                <div className="flex items-center gap-3 flex-wrap lg:flex-nowrap justify-center">
                    {/* Batch Name Pill */}
                    <div className="flex items-center bg-field px-4 py-2 rounded-xl border border-line">
                        <input type="text" value={batchName} onChange={(e) => setBatchName(e.target.value)} className="bg-transparent text-xs font-bold text-ink-soft outline-none w-[120px] md:w-[150px]" placeholder="Nombre del Lote..." />
                        <ChevronDown size={14} className="text-muted ml-1 shrink-0" />
                    </div>

                    {/* Provider Pill (Auto-feeding Datalist) */}
                    <div className="flex items-center bg-field px-4 py-2 rounded-xl border border-line">
                        <input
                            list="proveedores-list"
                            type="text"
                            value={proveedor}
                            onChange={(e) => setProveedor(e.target.value)}
                            className="bg-transparent text-xs font-bold text-ink-soft outline-none w-[130px] md:w-[160px]"
                            placeholder="Proveedor o Cliente..."
                        />
                        <datalist id="proveedores-list">
                            {listaProveedores.map((prov, i) => <option key={i} value={prov} />)}
                        </datalist>
                        <ChevronDown size={14} className="text-muted ml-1 shrink-0" />
                    </div>
                </div>

                {/* Zona Derecha: Finanzas y Herramientas Secundarias */}
                <div className="flex flex-wrap items-center justify-end gap-3 z-20 relative">


                    {/* Herramientas Secundarias (Iconos y Botón Principal Historial) */}
                    <div className="flex items-center gap-2">
                        {/* Google Sheets Connection Indicator */}
                        <div className="flex items-center gap-0.5">
                            <button 
                                onClick={async () => {
                                    if (!sheetsUrl) {
                                        // No URL configured — open the modal to paste one
                                        setSheetsUrlInput('');
                                        setShowSheetsUrlModal(true);
                                        return;
                                    }
                                    setSheetsSyncing(true);
                                    try {
                                        const res = await fetch('/api/products');
                                        const data = await res.json();
                                        if (data.success && data.data) {
                                            setProductDB(data.data);
                                            setSheetsConnected(data.sheetsConnected === true);
                                            if (data.sheetsConnected) {
                                                setSheetsProductCount(Object.keys(data.data).length);
                                                setSheetsLastSync(data.lastSheetsUpdate || new Date().toISOString());
                                            }
                                            showToast(`📊 Catálogo sincronizado: ${Object.keys(data.data).length} productos`, 'success');
                                        }
                                    } catch (err) {
                                        showToast('Error sincronizando con Google Sheets', 'error');
                                        setSheetsConnected(false);
                                    } finally {
                                        setSheetsSyncing(false);
                                    }
                                }}
                                className={`flex items-center gap-2 px-3 py-2 rounded-xl border transition-all text-xs font-bold ${
                                    sheetsConnected 
                                        ? 'bg-brand-green/10 border-brand-green/40 text-brand-green-ink hover:bg-brand-green/20' 
                                        : sheetsUrl 
                                            ? 'bg-card border-line text-muted hover:text-ink-soft shadow-sm'
                                            : 'bg-field border-dashed border-brand-green/50 text-brand-green-ink/70 hover:text-brand-green-ink hover:border-brand-green/60'
                                } ${sheetsUrl ? 'rounded-r-none border-r-0' : ''}`}
                                title={sheetsConnected 
                                    ? `Google Sheets conectado — ${sheetsProductCount} productos | Última sync: ${sheetsLastSync ? new Date(sheetsLastSync).toLocaleTimeString('es-CO') : 'N/A'}` 
                                    : sheetsUrl
                                        ? 'Click para sincronizar'
                                        : 'Click para configurar tu base de datos Google Sheets'
                                }
                            >
                                <div className="relative">
                                    {sheetsUrl ? (
                                        <RefreshCw size={14} className={sheetsSyncing ? 'animate-spin' : ''} />
                                    ) : (
                                        <Link2 size={14} />
                                    )}
                                    <div className={`absolute -top-0.5 -right-0.5 w-2 h-2 rounded-full ${sheetsConnected ? 'bg-brand-green' : sheetsUrl ? 'bg-faint' : 'bg-amber-500 animate-pulse'}`} />
                                </div>
                                <span className="hidden md:inline">
                                    {sheetsSyncing ? 'Sincronizando...' : sheetsConnected ? `${sheetsProductCount}` : sheetsUrl ? 'Sync' : 'Conectar BD'}
                                </span>
                            </button>
                            {/* Edit Sheets URL button — only shown when URL is configured */}
                            {sheetsUrl && (
                                <button
                                    onClick={() => {
                                        setSheetsUrlInput(sheetsUrl || '');
                                        setShowSheetsUrlModal(true);
                                    }}
                                    className="p-2 rounded-xl rounded-l-none border border-l-0 transition-all text-xs bg-field border-line text-faint hover:text-brand-green-ink hover:bg-brand-green/10"
                                    title="Cambiar URL de Google Sheets"
                                >
                                    <Pencil size={12} />
                                </button>
                            )}
                        </div>
                        <button onClick={migrateLocalToCloud} className="p-2.5 bg-field hover:bg-brand-green/20 text-brand-green-ink rounded-xl border border-line hover:border-brand-green/50 transition-all font-bold group" title="FORZAR: Migrar Backup Local a la Nube">
                            <CloudLightning size={16} className="group-hover:animate-pulse" />
                        </button>
                        <button onClick={() => fileInputRef.current?.click()} className="p-2.5 bg-field hover:bg-brand-blue/10 text-muted hover:text-brand-blue rounded-xl border border-line hover:border-brand-blue/30 transition-all font-bold" title="Importar Base de Datos">
                            <UploadCloud size={16} />
                        </button>
                        <div className="flex bg-field rounded-xl border border-line overflow-hidden shadow-[0_2px_10px_rgba(23,28,20,0.06)]">
                            <button onClick={() => navigateTo('SCANNER')} className={`flex items-center gap-2 px-4 py-2 font-black text-[10px] sm:text-xs uppercase tracking-wider transition-all ${view === 'SCANNER' ? 'bg-brand-blue/20 text-brand-blue' : 'text-muted hover:text-ink-soft hover:bg-ink/5'}`} title="Volver al Escáner">
                                <ScanLine size={14} /> Escáner
                            </button>
                            <button onClick={() => navigateTo('CRUCE')} className={`flex items-center gap-2 px-4 py-2 font-black text-[10px] sm:text-xs uppercase tracking-wider transition-all border-l border-line ${view === 'CRUCE' ? 'bg-brand-blue/20 text-brand-blue' : 'text-muted hover:text-ink-soft hover:bg-ink/5'}`} title="Cruce de mercancía: lo esperado vs. lo que llega">
                                <Target size={14} /> Cruce
                            </button>
                            <button onClick={() => navigateTo('PRODUCTS')} className={`flex items-center gap-2 px-4 py-2 font-black text-[10px] sm:text-xs uppercase tracking-wider transition-all border-l border-line ${view === 'PRODUCTS' ? 'bg-brand-blue/20 text-brand-blue' : 'text-muted hover:text-ink-soft hover:bg-ink/5'}`} title="Catálogo de Productos">
                                <PackageCheck size={14} /> Productos
                            </button>
                            <button onClick={() => navigateTo('INVENTARIO')} className={`flex items-center gap-2 px-4 py-2 font-black text-[10px] sm:text-xs uppercase tracking-wider transition-all border-l border-line ${view === 'INVENTARIO' ? 'bg-brand-blue/20 text-brand-blue' : 'text-muted hover:text-ink-soft hover:bg-ink/5'}`} title="Inventario activo en Holded con costo ponderado">
                                <Warehouse size={14} /> Inventario
                            </button>
                            <button onClick={() => navigateTo('HISTORY')} className={`flex items-center gap-2 px-4 py-2 font-black text-[10px] sm:text-xs uppercase tracking-wider transition-all border-l border-line ${view === 'HISTORY' ? 'bg-brand-blue/20 text-brand-blue' : 'text-muted hover:text-ink-soft hover:bg-ink/5'}`} title="Ver Historial">
                                <History size={14} /> Historial
                            </button>
                            <button onClick={() => navigateTo('STATS')} className={`flex items-center gap-2 px-4 py-2 font-black text-[10px] sm:text-xs uppercase tracking-wider transition-all border-l border-line ${view === 'STATS' ? 'bg-brand-blue/20 text-brand-blue' : 'text-muted hover:text-ink-soft hover:bg-ink/5'}`} title="Estadísticas e indicadores">
                                <BarChart3 size={14} /> Estadísticas
                            </button>
                        </div>
                    </div>

                    {/* Controles de Audio */}
                    <div className="flex items-center gap-2">
                        <div className="flex items-center gap-2 bg-field border border-line rounded-xl px-3 py-1.5">
                            <span className="text-[10px] font-bold text-brand-blue uppercase tracking-widest w-[28px] text-center">{speechRate.toFixed(1)}x</span>
                            <input
                                type="range"
                                min="0.5"
                                max="2.0"
                                step="0.1"
                                value={speechRate}
                                onChange={(e) => setSpeechRate(parseFloat(e.target.value))}
                                className="w-[80px] h-1.5 accent-blue-500 cursor-pointer"
                                title="Velocidad de Voz"
                            />
                        </div>
                        <button onClick={() => setIsAudioEnabled(!isAudioEnabled)} className={`w-[36px] h-[36px] border rounded-xl transition-colors flex items-center justify-center ${isAudioEnabled ? 'bg-brand-blue/10 border-brand-blue/30 text-brand-blue hover:bg-brand-blue/20' : 'bg-field border-line text-muted hover:text-muted'}`} title={isAudioEnabled ? "Silenciar Asistente" : "Activar Asistente"}>
                            {isAudioEnabled ? <Volume2 size={16} /> : <VolumeX size={16} />}
                        </button>
                    </div>

                    {/* Auth: User + Logout */}
                    <div className="flex items-center gap-2">
                        {currentUser && (
                            <span className="text-[9px] font-bold tracking-widest uppercase text-faint hidden 2xl:inline">{currentUser.email}</span>
                        )}
                        <button
                            onClick={async () => {
                                await fetch('/api/auth/logout', { method: 'POST' });
                                window.location.href = '/login';
                            }}
                            className="w-[36px] h-[36px] border rounded-xl transition-colors flex items-center justify-center bg-field border-line text-muted hover:text-red-600 hover:border-red-500/30 hover:bg-red-500/10"
                            title="Cerrar sesión"
                        >
                            <LogOut size={16} />
                        </button>
                    </div>
                </div>
            </header>

            {/* Container Principal Condicionado a la Vista */}
            <main className="flex-1 flex flex-col lg:flex-row gap-6 py-6 px-4 md:px-6 2xl:px-10 w-full min-h-0 overflow-y-auto lg:overflow-hidden custom-scrollbar">

                {view === 'INVENTARIO' ? (() => {
                    const fmtFecha = (iso: string) => { const d = new Date(iso); return isNaN(d.getTime()) ? '' : `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`; };
                    const term = invSearch.trim().toLowerCase();
                    const categorias = Array.from(new Set((invRows || []).map(r => (r.categoria || '').trim()).filter(Boolean))).sort((a, b) => a.localeCompare(b));
                    const filas = (invRows || [])
                        .filter(r => !term || r.nombre.toLowerCase().includes(term) || r.upc.includes(term) || (r.sku || '').toLowerCase().includes(term) || (r.categoria || '').toLowerCase().includes(term))
                        .filter(r => !invCategoria || (invCategoria === '__sin__' ? !(r.categoria || '').trim() : (r.categoria || '').trim() === invCategoria))
                        .sort((a, b) => invPorCategoria
                            ? (((a.categoria || '').trim() || '\uffff').localeCompare((b.categoria || '').trim() || '\uffff') || a.nombre.localeCompare(b.nombre))
                            : (b.stock - a.stock || a.nombre.localeCompare(b.nombre)));
                    const totalUnidades = (invRows || []).reduce((a, r) => a + r.stock, 0);
                    const valorUsd = (invRows || []).reduce((a, r) => a + (r.costoUsd !== null ? r.costoUsd * r.cubiertas : 0), 0);
                    const valorCop = (invRows || []).reduce((a, r) => a + (r.costoCop !== null ? r.costoCop * r.cubiertas : 0), 0);
                    const valorVenta = (invRows || []).reduce((a, r) => a + r.precio * r.stock, 0);
                    const sinCosto = (invRows || []).filter(r => r.costoUsd === null).length;
                    return (
                    <div className="flex-1 flex flex-col gap-6 w-full animate-in fade-in duration-300 overflow-y-auto pr-2 custom-scrollbar h-full min-h-0">
                        <div className="flex items-center justify-between gap-4 flex-wrap mb-2">
                            <div className="flex items-center gap-3 text-ink">
                                <Warehouse size={24} className="text-brand-blue" />
                                <div>
                                    <h2 className="font-display text-2xl tracking-[0.08em] uppercase leading-none">Inventario</h2>
                                    <p className="text-[10px] font-bold uppercase tracking-widest text-muted mt-1">Stock activo en Holded · costo ponderado por lotes de INGRESADOS{invFetchedAt ? ` · actualizado ${new Date(invFetchedAt).toLocaleTimeString('es-CO', { hour: '2-digit', minute: '2-digit' })}` : ''}</p>
                                </div>
                            </div>
                            <div className="flex items-center gap-3 flex-wrap">
                                <div className="relative">
                                    <Search size={16} className="absolute left-4 top-1/2 -translate-y-1/2 text-muted" />
                                    <input type="text" value={invSearch} onChange={e => setInvSearch(e.target.value)} placeholder="Buscar producto, UPC, SKU o categoría..." className="w-[320px] bg-white/70 border border-line rounded-xl pl-11 pr-4 py-3 outline-none focus:ring-1 focus:ring-brand-blue transition-all font-medium text-ink placeholder-faint" />
                                </div>
                                <select
                                    value={invCategoria}
                                    onChange={e => setInvCategoria(e.target.value)}
                                    className="bg-white/70 border border-line rounded-xl px-4 py-3 outline-none focus:ring-1 focus:ring-brand-blue transition-all font-bold text-xs uppercase tracking-wider text-ink cursor-pointer"
                                    title="Filtrar por categoría"
                                >
                                    <option value="">Todas las categorías</option>
                                    {categorias.map(c => <option key={c} value={c}>{c}</option>)}
                                    <option value="__sin__">Sin categoría</option>
                                </select>
                                <button
                                    onClick={() => setInvPorCategoria(v => !v)}
                                    className={`flex items-center gap-2 px-5 py-3 rounded-xl text-xs font-black uppercase tracking-widest transition-colors border ${invPorCategoria ? 'bg-brand-blue text-white border-brand-blue shadow-[0_4px_14px_rgba(58,82,218,0.35)]' : 'glass text-ink-soft hover:bg-white border-transparent'}`}
                                    title={invPorCategoria ? 'Volver al orden por unidades (más stock arriba)' : 'Agrupar por categoría para poner precios'}
                                >
                                    <Tags size={14} /> {invPorCategoria ? 'Por categorías' : 'Organizar por categorías'}
                                </button>
                                <button onClick={() => cargarInventario(true)} disabled={invLoading} className="flex items-center gap-2 px-5 py-3 glass hover:bg-white rounded-xl text-xs font-black uppercase tracking-widest text-ink-soft transition-colors disabled:opacity-60">
                                    <RefreshCw size={14} className={invLoading ? 'animate-spin' : ''} /> {invLoading ? 'Consultando Holded...' : 'Actualizar'}
                                </button>
                                <button
                                    onClick={() => { if (confirm('Esto vuelve a leer en Holded las facturas y tickets de venta de los últimos 2 años para recalcular "Sin venta hace".\n\nÚsalo si borraste o editaste facturas antiguas. Tarda unos segundos y consume más llamadas a la API.\n\n¿Continuar?')) cargarInventario(true, true); }}
                                    disabled={invLoading}
                                    className="flex items-center gap-2 px-4 py-3 glass hover:bg-white rounded-xl text-[10px] font-black uppercase tracking-widest text-muted hover:text-ink transition-colors disabled:opacity-60"
                                    title="Releer todas las ventas de los últimos 2 años en Holded (por facturas borradas o editadas hace tiempo)"
                                >
                                    <History size={13} /> Resincronizar ventas
                                </button>
                                <button
                                    onClick={enviarCostosAHolded}
                                    disabled={invLoading || invEnviandoCostos || !invRows}
                                    className="flex items-center gap-2 px-4 py-3 glass hover:bg-white rounded-xl text-[10px] font-black uppercase tracking-widest text-muted hover:text-ink transition-colors disabled:opacity-60"
                                    title="Escribir en Holded el costo ponderado (COP) de cada producto; solo se envían los que cambiaron"
                                >
                                    <DollarSign size={13} className={invEnviandoCostos ? 'animate-pulse' : ''} /> {invEnviandoCostos ? 'Enviando costos...' : 'Enviar costos a Holded'}
                                </button>
                            </div>
                        </div>

                        {invError ? (
                            <div className="glass rounded-3xl p-8 flex flex-col items-center text-center gap-3">
                                <AlertTriangle size={36} className="text-red-600" />
                                <p className="font-bold text-ink">No se pudo consultar el inventario de Holded</p>
                                <p className="text-xs text-muted max-w-md">{invError}</p>
                                <button onClick={() => cargarInventario(true)} className="mt-2 px-5 py-2.5 bg-brand-blue hover:bg-brand-blue-hover text-white font-black text-xs uppercase tracking-widest rounded-xl">Reintentar</button>
                            </div>
                        ) : invRows === null ? (
                            <div className="glass rounded-3xl p-14 flex flex-col items-center justify-center text-center opacity-70">
                                <RefreshCw size={36} className="text-brand-blue animate-spin mb-4" />
                                <p className="text-muted font-bold uppercase tracking-widest text-sm">Consultando el inventario en Holded...</p>
                            </div>
                        ) : (
                            <>
                                {/* KPIs */}
                                <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-5 gap-4">
                                    <div className="col-span-2 bg-brand-green rounded-3xl p-5 flex flex-col justify-between shadow-[0_12px_32px_rgba(91,202,45,0.35)] min-h-[120px]">
                                        <span className="text-[10px] font-black uppercase tracking-[0.14em] text-ink/70">Valor del inventario a costo (COP)</span>
                                        <span className="font-tech text-3xl xl:text-4xl text-ink leading-none">{formatMoney(Math.round(valorCop), 'COP')}</span>
                                        <span className="text-[10px] font-bold text-ink/60 uppercase tracking-wider mt-1">≈ {formatMoney(Math.round(valorUsd), 'USD')} a costo USD</span>
                                    </div>
                                    <div className="glass rounded-3xl p-5 flex flex-col justify-between min-h-[120px]">
                                        <span className="text-[10px] font-black uppercase tracking-[0.14em] text-muted">Unidades en stock</span>
                                        <span className="font-tech text-3xl text-ink leading-none">{totalUnidades.toLocaleString('es-CO')}</span>
                                        <span className="text-[10px] font-bold text-muted uppercase tracking-wider">{invRows.length} productos</span>
                                    </div>
                                    <div className="glass rounded-3xl p-5 flex flex-col justify-between min-h-[120px]">
                                        <span className="text-[10px] font-black uppercase tracking-[0.14em] text-muted">Valor a precio de venta</span>
                                        <span className="font-tech text-2xl text-ink leading-none">{formatMoney(Math.round(valorVenta), 'COP')}</span>
                                        {valorCop > 0 && valorVenta > 0 && <span className="text-[10px] font-bold text-brand-green-ink uppercase tracking-wider">margen {(((valorVenta - valorCop) / valorVenta) * 100).toFixed(0)}%</span>}
                                    </div>
                                    <div className="glass rounded-3xl p-5 flex flex-col justify-between min-h-[120px]">
                                        <span className="text-[10px] font-black uppercase tracking-[0.14em] text-muted">Sin costo conocido</span>
                                        <span className={`font-tech text-3xl leading-none ${sinCosto > 0 ? 'text-amber-700' : 'text-ink'}`}>{sinCosto}</span>
                                        <span className="text-[10px] font-bold text-muted uppercase tracking-wider">sin ingresos en la app</span>
                                    </div>
                                </div>

                                {/* Estado de la sincronización de ventas con Holded */}
                                {invVentasInfo && (
                                    <div className={`rounded-2xl border px-4 py-2.5 mb-4 text-[10px] font-bold uppercase tracking-wider ${invVentasInfo.errores > 0 || invVentasInfo.totalDocs === 0 ? 'bg-red-500/10 border-red-500/40 text-red-700' : (invVentasInfo.conLineas ?? 0) === 0 ? 'bg-amber-500/10 border-amber-500/40 text-amber-800' : 'bg-white/60 border-line text-muted'}`}>
                                        <span className="mr-3">Ventas Holded: {invVentasInfo.totalDocs.toLocaleString('es-CO')} documentos en el índice · {(invVentasInfo.conLineas ?? 0).toLocaleString('es-CO')} con líneas de producto{(invVentasInfo.pendientes ?? 0) > 0 ? ` · ${invVentasInfo.pendientes} pendientes de detalle (se completan en próximas cargas)` : ''} · sync {invVentasInfo.modo}</span>
                                        {invVentasInfo.totalDocs === 0 && <span className="block mt-1 normal-case tracking-normal">Holded no devolvió facturas ni tickets de venta. Revisa /api/holded/diagnose-sales o pulsa "Resincronizar ventas".</span>}
                                        {(invVentasInfo.detalle || []).map((d, i) => <span key={i} className="block mt-0.5 normal-case tracking-normal font-mono text-[10px]">{d}</span>)}
                                    </div>
                                )}

                                {/* Tabla */}
                                <div className="glass rounded-3xl overflow-hidden pb-2 mb-12 shrink-0">
                                    <div className="overflow-x-auto">
                                        <table className="w-full text-left text-sm">
                                            <thead>
                                                <tr className="text-muted uppercase tracking-wider text-[10px] border-b border-line">
                                                    <th className="px-6 py-4 font-black">Producto</th>
                                                    <th className="px-4 py-4 font-black text-right">Stock</th>
                                                    <th className="px-4 py-4 font-black text-right">Costo pond. USD</th>
                                                    <th className="px-4 py-4 font-black text-right">Costo pond. COP</th>
                                                    <th className="px-4 py-4 font-black text-center">Lotes</th>
                                                    <th className="px-4 py-4 font-black text-right">Precio venta (Holded)</th>
                                                    <th className="px-4 py-4 font-black text-right">Utilidad</th>
                                                    <th className="px-4 py-4 font-black text-right">Margen</th>
                                                    <th className="px-6 py-4 font-black text-right">Ventas</th>
                                                </tr>
                                            </thead>
                                            <tbody className="divide-y divide-line/60">
                                                {filas.map((r, idx) => {
                                                    const margen = r.costoCop !== null && r.precio > 0 ? ((r.precio - r.costoCop) / r.precio) * 100 : null;
                                                    const utilidad = r.costoCop !== null && r.precio > 0 ? r.precio - r.costoCop : null;
                                                    // Ventas: última venta real en Holded; si llegó después de la última venta, el reloj corre desde la llegada
                                                    const ventaTs = r.ultimaVenta ? new Date(r.ultimaVenta).getTime() : NaN;
                                                    const llegadaTs = r.ultimaLlegada ? new Date(r.ultimaLlegada).getTime() : NaN;
                                                    const dias = (ts: number) => Math.max(0, Math.floor((Date.now() - ts) / 86400000));
                                                    const hace = (ts: number) => { const d = dias(ts); return d === 0 ? 'hoy' : d === 1 ? 'ayer' : `hace ${d} d`; };
                                                    const desdeLlegada = !isNaN(llegadaTs) && (isNaN(ventaTs) || llegadaTs > ventaTs);
                                                    const diasSinVenta = isNaN(ventaTs) && isNaN(llegadaTs) ? null : dias(desdeLlegada ? llegadaTs : ventaTs);
                                                    const semaforo = diasSinVenta === null ? '' : diasSinVenta <= 7 ? 'text-brand-green-ink bg-brand-green/10 border-brand-green/40' : diasSinVenta <= 30 ? 'text-amber-700 bg-amber-500/10 border-amber-500/40' : 'text-red-700 bg-red-500/10 border-red-500/40';
                                                    const vinculadosExtra = (r.vinculados || []).length > 1;
                                                    const catActual = (r.categoria || '').trim() || 'Sin categoría';
                                                    const catPrev = idx > 0 ? ((filas[idx - 1].categoria || '').trim() || 'Sin categoría') : null;
                                                    const nuevaCategoria = invPorCategoria && !invCategoria && catActual !== catPrev;
                                                    return (
                                                        <React.Fragment key={r.holdedId}>
                                                        {nuevaCategoria && (
                                                            <tr className="bg-brand-blue/5">
                                                                <td colSpan={9} className="px-6 py-2"><span className="flex items-center gap-2 text-[10px] font-black uppercase tracking-[0.14em] text-brand-blue"><Tags size={12} /> {catActual} <span className="text-faint font-bold">· {filas.filter(f => ((f.categoria || '').trim() || 'Sin categoría') === catActual).length}</span></span></td>
                                                            </tr>
                                                        )}
                                                        <tr className="hover:bg-ink/5 transition-colors h-[76px]">
                                                            <td className="px-6 py-3">
                                                                <div className="flex items-center gap-3">
                                                                    <div className="w-11 h-11 bg-white rounded-lg border border-line overflow-hidden flex items-center justify-center shrink-0">
                                                                        {r.imagen && (r.imagen.startsWith('http') || r.imagen.startsWith('data:')) ? <img src={r.imagen} alt="" className="max-w-full max-h-full object-contain" /> : <ImageIcon size={16} className="text-muted" />}
                                                                    </div>
                                                                    <div className="min-w-0">
                                                                        <span className="font-bold text-ink block truncate max-w-[300px]" title={r.nombre}>{r.nombre}</span>
                                                                        <span className="text-[10px] font-mono text-muted">{r.sku || r.upc}{r.categoria ? ` · ${r.categoria}` : <span className="text-amber-700"> · sin categoría</span>}</span>
                                                                    </div>
                                                                    <button onClick={() => editarProductoDesdeInventario(r)} className="p-1.5 rounded-lg text-muted hover:text-brand-blue hover:bg-brand-blue/10 transition-colors shrink-0" title="Editar nombre, categoría o imagen (se actualiza en Holded y en la BD; el Excel se sincroniza solo)">
                                                                        <Pencil size={13} />
                                                                    </button>
                                                                </div>
                                                            </td>
                                                            <td className="px-4 py-3 text-right font-tech text-xl text-ink">{r.stock}</td>
                                                            <td className="px-4 py-3 text-right font-mono font-black text-ink whitespace-nowrap">
                                                                {r.costoUsd !== null ? (
                                                                    <span className="inline-flex items-center gap-1 justify-end">
                                                                        {r.usdParcial && <AlertTriangle size={12} className="text-amber-600" />}
                                                                        USD ${r.costoUsd.toLocaleString('es-CO')}
                                                                    </span>
                                                                ) : <span className="text-faint" title={(r.unidadesSinCosto || 0) > 0 ? 'Todos los lotes en stock entraron sin costo: revisar' : 'Sin ingresos en la app'}>—</span>}
                                                                {r.costoUsd !== null && r.cubiertas < r.stock && (
                                                                    <span className="block text-[9px] font-bold uppercase tracking-wider text-amber-700" title="Hay más unidades en stock que las ingresadas por la app; el costo se calcula sobre las que sí tienen historial">sobre {r.cubiertas} de {r.stock} und</span>
                                                                )}
                                                                {r.usdParcial && (
                                                                    <span className="block text-[9px] font-bold uppercase tracking-wider text-amber-700" title={`${r.unidadesSinCosto} unidad(es) vienen de lotes ingresados SIN costo; el promedio se calculó con las demás. Despliega los lotes y corrige el que está en ámbar.`}>revisar: {r.unidadesSinCosto} und sin costo</span>
                                                                )}
                                                            </td>
                                                            <td className="px-4 py-3 text-right font-mono font-black text-brand-green-ink whitespace-nowrap">
                                                                {r.costoCop !== null ? (
                                                                    <span className="inline-flex items-center gap-1 justify-end">
                                                                        {r.copParcial && <AlertTriangle size={12} className="text-amber-600" />}
                                                                        {formatMoney(r.costoCop, 'COP')}
                                                                    </span>
                                                                ) : <span className="text-faint" title={(r.unidadesSinTrm || 0) > 0 ? 'Ningún lote en stock tiene TRM: revisar los lotes en ámbar' : 'Sin costo conocido'}>—</span>}
                                                                {r.copParcial && (
                                                                    <span className="block text-[9px] font-bold uppercase tracking-wider text-amber-700" title={`${r.unidadesSinTrm} unidad(es) vienen de lotes SIN TRM; el costo en pesos se calculó con las demás. Despliega los lotes y corrige el que está en ámbar.`}>revisar: {r.unidadesSinTrm} und sin TRM</span>
                                                                )}
                                                            </td>
                                                            <td className="px-4 py-3 text-center">
                                                                {r.lotes.length === 0 ? (
                                                                    <span className="text-[10px] text-faint uppercase font-bold tracking-wider whitespace-nowrap">sin ingresos</span>
                                                                ) : (
                                                                    <button
                                                                        onClick={() => setInvLotesAbiertos(prev => ({ ...prev, [r.holdedId]: !prev[r.holdedId] }))}
                                                                        className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-[10px] font-black uppercase tracking-wider whitespace-nowrap transition-colors ${invLotesAbiertos[r.holdedId] ? 'bg-brand-blue text-white border-brand-blue' : 'bg-white/70 text-ink-soft border-line hover:border-brand-blue hover:text-brand-blue'}`}
                                                                        title={invLotesAbiertos[r.holdedId] ? 'Ocultar desglose del stock por lotes' : 'Ver cómo está repartido el stock actual por lotes'}
                                                                    >
                                                                        {r.lotes.length} {r.lotes.length === 1 ? 'lote' : 'lotes'}
                                                                        <ChevronDown size={12} className={`transition-transform ${invLotesAbiertos[r.holdedId] ? 'rotate-180' : ''}`} />
                                                                    </button>
                                                                )}
                                                            </td>
                                                            <td className="px-4 py-3 text-right">
                                                                <div className="inline-flex items-center gap-1 bg-white/80 border border-line rounded-xl px-3 py-1.5 focus-within:ring-2 focus-within:ring-brand-blue">
                                                                    <span className="text-muted text-xs font-bold">$</span>
                                                                    <input
                                                                        type="text"
                                                                        inputMode="numeric"
                                                                        key={`${r.holdedId}-${r.precio}`}
                                                                        defaultValue={formatearMiles(r.precio)}
                                                                        disabled={invSavingId === r.holdedId}
                                                                        onChange={e => { const el = e.target; el.value = formatearMiles(el.value); }}
                                                                        onBlur={e => guardarPrecio(r, e.target.value)}
                                                                        onKeyDown={e => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }}
                                                                        className="w-[120px] bg-transparent outline-none text-right font-mono font-black text-ink disabled:opacity-50"
                                                                        title="Edita y presiona Enter (o sal del campo) para guardar en Holded"
                                                                    />
                                                                    {invSavingId === r.holdedId && <RefreshCw size={12} className="animate-spin text-brand-blue" />}
                                                                </div>
                                                            </td>
                                                            <td className="px-4 py-3 text-right whitespace-nowrap">
                                                                {utilidad === null ? <span className="text-faint">—</span> : (
                                                                    <span className={`font-mono font-black ${utilidad < 0 ? 'text-red-700' : 'text-brand-green-ink'}`} title={utilidad < 0 ? 'Este producto se vende por debajo del costo ponderado (pérdida)' : 'Precio de venta menos costo ponderado, por unidad'}>
                                                                        {utilidad < 0 ? '-' : ''}{formatMoney(Math.abs(Math.round(utilidad)), 'COP')}
                                                                    </span>
                                                                )}
                                                            </td>
                                                            <td className="px-4 py-3 text-right">
                                                                {margen === null ? <span className="text-faint">—</span> : (
                                                                    <span className={`text-[10px] font-black uppercase tracking-wider px-2.5 py-1 rounded-md border ${margen < 0 ? 'text-red-700 bg-red-500/10 border-red-500/40' : margen < 10 ? 'text-amber-700 bg-amber-500/10 border-amber-500/40' : 'text-brand-green-ink bg-brand-green/10 border-brand-green/40'}`}>{margen.toFixed(0)}%</span>
                                                                )}
                                                            </td>
                                                            <td className="px-6 py-3 text-right">
                                                                {diasSinVenta === null ? (
                                                                    <span className="text-[10px] text-faint uppercase font-bold tracking-wider" title="Sin ventas en Holded en los últimos 2 años y sin ingresos en la app">sin datos</span>
                                                                ) : (
                                                                    <span className="inline-flex flex-col items-end gap-1 max-w-[240px]">
                                                                        {/* Línea 1: la última venta real, o aviso de que no se ha vendido desde que llegó */}
                                                                        {!isNaN(ventaTs) && !desdeLlegada ? (
                                                                            <span className={`text-[10px] font-black uppercase tracking-wider px-2.5 py-1 rounded-md border whitespace-nowrap ${semaforo}`} title={`Última factura o ticket de venta en Holded: ${fmtFecha(r.ultimaVenta!)}`}>
                                                                                Vendido {hace(ventaTs)} · {fmtFecha(r.ultimaVenta!)}
                                                                            </span>
                                                                        ) : (
                                                                            <span className={`text-[10px] font-black uppercase tracking-wider px-2.5 py-1 rounded-md border whitespace-nowrap ${semaforo}`} title={r.ultimaVenta ? `Última venta anterior a la llegada: ${fmtFecha(r.ultimaVenta)}` : 'No registra ventas en Holded en los últimos 2 años'}>
                                                                                Sin venta desde que llegó
                                                                            </span>
                                                                        )}
                                                                        {/* Línea 2: llegada y cuántas unidades se vendieron desde entonces */}
                                                                        <span className="text-[9px] font-bold uppercase tracking-wider text-muted leading-tight" title="Llegada = fecha del lote más antiguo que todavía tiene unidades en el stock actual">
                                                                            {!isNaN(llegadaTs)
                                                                                ? <>Llegó {hace(llegadaTs)} ({fmtFecha(r.ultimaLlegada!)}) · vendidos desde entonces: <span className="text-ink">{r.vendidosDesdeLlegada ?? 0} und</span></>
                                                                                : <>Sin ingreso en la app · vendidos 90 d: <span className="text-ink">{r.vendidos90d ?? 0} und</span></>}
                                                                        </span>
                                                                    </span>
                                                                )}
                                                            </td>
                                                        </tr>
                                                        {invLotesAbiertos[r.holdedId] && r.lotes.length > 0 && (
                                                            <tr className="bg-brand-blue/5">
                                                                <td colSpan={9} className="px-6 py-3">
                                                                    <div className="flex flex-wrap items-center gap-2">
                                                                        <span className="text-[10px] font-black uppercase tracking-[0.14em] text-brand-blue mr-1">Stock actual repartido en:</span>
                                                                        {r.lotes.map(l => (
                                                                            <button key={l.lote + l.fecha} onClick={() => reabrirLoteDesdeInventario(l)} className={`inline-flex items-center gap-2 text-[11px] font-bold font-mono bg-white/80 border px-3 py-1 rounded-lg whitespace-nowrap transition-colors hover:bg-brand-blue hover:text-white hover:border-brand-blue ${l.costoUsd <= 0 || l.trm <= 1 ? 'border-amber-500/50 text-amber-800' : 'border-line text-ink'}`}
                                                                                title={`Lote ${l.lote} · ${l.tomadas} und · USD $${l.costoUsd}${l.trm > 1 ? ` · TRM ${l.trm}` : ' · SIN TRM (por eso no hay costo en COP)'}${l.costoUsd <= 0 ? ' · SIN COSTO (baja el promedio)' : ''}${(l.seriales || []).length ? ` · S/N ${(l.seriales || []).join(', ')}` : ''}\nClic para reabrir este ingreso y corregirlo`}>
                                                                                <Pencil size={10} className="opacity-60" />
                                                                                <span>{fmtFecha(l.fecha)}</span>
                                                                                <span className="text-brand-blue">{l.tomadas} und</span>
                                                                                <span className="text-faint">USD ${l.costoUsd.toLocaleString('es-CO')}</span>
                                                                                {(l.costoUsd <= 0 || l.trm <= 1) && <span className="text-amber-700">⚠ {l.costoUsd <= 0 ? 'sin costo' : 'sin TRM'}</span>}
                                                                            </button>
                                                                        ))}
                                                                        {r.cubiertas < r.stock && <span className="text-[10px] font-bold uppercase tracking-wider text-amber-700">{r.stock - r.cubiertas} und sin ingreso en la app</span>}
                                                                    </div>
                                                                    {r.lotes.some(l => l.trm <= 1 || l.costoUsd <= 0) && (
                                                                        <div className="mt-2 text-[10px] font-bold uppercase tracking-wider text-amber-700 flex items-center gap-1.5">
                                                                            <AlertTriangle size={12} /> Lotes en ámbar: sin TRM o sin costo. Haz clic en el lote para reabrir ese ingreso, corregirlo y guardarlo; el costo se recalcula al volver.
                                                                        </div>
                                                                    )}
                                                                    {vinculadosExtra && (
                                                                        <div className="mt-2 flex flex-wrap items-center gap-2 text-[10px] font-bold uppercase tracking-wider text-red-700">
                                                                            <AlertTriangle size={12} /> {r.vinculados!.length} productos de la app apuntan a este mismo producto de Holded:
                                                                            {r.vinculados!.map(v => <span key={v.upc} className="font-mono normal-case tracking-normal bg-white/80 border border-red-500/30 px-2 py-0.5 rounded-md">{v.upc} · {v.nombre}</span>)}
                                                                        </div>
                                                                    )}
                                                                </td>
                                                            </tr>
                                                        )}
                                                        </React.Fragment>
                                                    );
                                                })}
                                                {filas.length === 0 && (
                                                    <tr><td colSpan={9} className="px-6 py-10 text-center text-muted font-bold uppercase tracking-widest text-xs">{invRows.length === 0 ? 'Holded no reporta productos con stock' : 'Sin resultados para la búsqueda'}</td></tr>
                                                )}
                                            </tbody>
                                        </table>
                                    </div>
                                </div>
                            </>
                        )}
                    </div>
                    );
                })() : view === 'CRUCE' ? (
                    <div className="flex-1 flex flex-col gap-6 w-full animate-in fade-in duration-300 overflow-y-auto pr-2 custom-scrollbar h-full min-h-0">
                        <div className="flex items-center gap-3 text-ink mb-2">
                            <Target size={24} className="text-brand-blue" />
                            <h2 className="font-display text-2xl tracking-[0.08em] uppercase">Cruce de Mercancía</h2>
                        </div>

                        <div className="grid grid-cols-1 xl:grid-cols-5 gap-6 pb-12">
                            {/* Configuración de lo esperado */}
                            <div className="glass rounded-3xl p-6 flex flex-col gap-5 xl:col-span-2 self-start">
                                <div>
                                    <h3 className="font-black text-ink text-sm uppercase tracking-wider mb-1">1. Define lo que esperas</h3>
                                    <p className="text-xs text-muted">Cuando te avisen un envío, registra aquí lo que debe llegar. A medida que escaneen en la pestaña Escáner, el cruce se actualiza solo. <span className="font-bold text-ink-soft">Solo informa, nunca bloquea el ingreso.</span></p>
                                </div>
                                <div>
                                    <label className="block text-xs font-bold uppercase tracking-wider mb-2 text-muted">Total de unidades esperadas</label>
                                    <input
                                        type="number"
                                        min="1"
                                        value={metaTotalInput}
                                        onChange={e => setMetaTotalInput(e.target.value)}
                                        className="w-full bg-white/70 border border-line rounded-xl px-4 py-3 outline-none focus:ring-2 focus:ring-brand-blue focus:bg-white transition-all text-ink placeholder-faint font-tech text-xl"
                                        placeholder="Ej: 370"
                                    />
                                </div>
                                <div>
                                    <label className="block text-xs font-bold uppercase tracking-wider mb-2 text-muted">Lista por producto (opcional)</label>
                                    <textarea
                                        value={metaText}
                                        onChange={e => setMetaText(e.target.value)}
                                        rows={9}
                                        className="w-full bg-white/70 border border-line rounded-xl px-4 py-3 outline-none focus:ring-2 focus:ring-brand-blue focus:bg-white transition-all text-ink placeholder-faint font-mono text-xs"
                                        placeholder={"Pega la lista que te enviaron: un UPC por línea con su cantidad.\n\n0810116380008 5\n195949573040 12\n\n(si no pones cantidad, cuenta 1)"}
                                    />
                                </div>
                                <div className="flex gap-3">
                                    <button onClick={aplicarMeta} className="flex-1 flex items-center justify-center gap-2 px-6 py-3 bg-brand-green hover:bg-brand-green-bright text-ink font-black rounded-xl text-xs uppercase tracking-widest transition-colors">
                                        <Target size={16} /> Aplicar meta
                                    </button>
                                    {(metaTotal !== null || Object.keys(metaItems).length > 0) && (
                                        <button onClick={quitarMeta} className="px-4 py-3 font-bold text-red-600 hover:bg-red-500/10 rounded-xl text-xs uppercase tracking-wider border border-red-500/30 transition-colors">
                                            Quitar
                                        </button>
                                    )}
                                </div>
                            </div>

                            {/* Avance en vivo */}
                            <div className="xl:col-span-3 flex flex-col gap-6">
                                {metaTotal === null && Object.keys(metaItems).length === 0 ? (
                                    <div className="glass rounded-3xl p-10 flex flex-col items-center justify-center text-center opacity-60 min-h-[280px]">
                                        <Target size={48} className="text-faint mb-4" />
                                        <p className="text-muted font-bold uppercase tracking-widest text-sm">Sin meta configurada</p>
                                        <p className="text-xs text-faint mt-2 max-w-sm">Define el total esperado o pega la lista del envío y aquí verás en vivo qué llegó completo, qué falta y qué llegó de más.</p>
                                    </div>
                                ) : (
                                    <>
                                        {/* Progreso total */}
                                        <div className={`rounded-3xl p-6 flex flex-col gap-3 transition-colors duration-500 ${metaTotal !== null && totalUnits >= metaTotal ? 'bg-brand-green text-ink shadow-[0_12px_32px_rgba(91,202,45,0.35)]' : 'glass text-ink'}`}>
                                            <div className="flex items-end justify-between gap-4 flex-wrap">
                                                <div>
                                                    <span className="text-[10px] font-black uppercase tracking-[0.14em] opacity-70">Avance del ingreso</span>
                                                    <div className="flex items-baseline gap-2 mt-1">
                                                        <span className="font-tech text-5xl leading-none">{totalUnits}</span>
                                                        {metaTotal !== null && <span className="font-tech text-2xl leading-none opacity-60">/ {metaTotal}</span>}
                                                        <span className="text-xs font-black uppercase tracking-wider opacity-70 ml-1">und</span>
                                                    </div>
                                                </div>
                                                <div className="flex gap-2 flex-wrap">
                                                    {Object.keys(metaItems).length > 0 && (
                                                        <span className="text-[10px] font-black uppercase tracking-wider bg-white/60 border border-line text-ink px-3 py-1.5 rounded-lg">{cruceCompletos}/{cruceRows.length} productos completos</span>
                                                    )}
                                                    {metaTotal !== null && totalUnits > metaTotal && (
                                                        <span className="text-[10px] font-black uppercase tracking-wider bg-amber-500 text-ink px-3 py-1.5 rounded-lg">+{totalUnits - metaTotal} de más</span>
                                                    )}
                                                    {noEsperados.length > 0 && (
                                                        <span className="text-[10px] font-black uppercase tracking-wider bg-red-500/10 border border-red-500/40 text-red-700 px-3 py-1.5 rounded-lg">{noEsperados.length} no esperados</span>
                                                    )}
                                                </div>
                                            </div>
                                            {metaTotal !== null && (
                                                <div className="h-2.5 bg-ink/10 rounded-full overflow-hidden">
                                                    <div className={`h-full rounded-full transition-all duration-300 ${totalUnits >= metaTotal ? 'bg-ink/70' : 'bg-brand-blue'}`} style={{ width: `${Math.min(100, (totalUnits / Math.max(1, metaTotal)) * 100)}%` }} />
                                                </div>
                                            )}
                                        </div>

                                        {/* Tabla del cruce por producto */}
                                        {Object.keys(metaItems).length > 0 && (
                                            <div className="glass rounded-3xl overflow-hidden">
                                                <div className="px-6 py-4 border-b border-line flex items-center justify-between">
                                                    <h3 className="font-black text-ink text-sm uppercase tracking-wider">Detalle del cruce</h3>
                                                    <span className="text-[10px] font-bold uppercase tracking-wider text-muted">{cruceRows.length} productos esperados</span>
                                                </div>
                                                <table className="w-full text-left text-sm">
                                                    <thead>
                                                        <tr className="text-muted uppercase tracking-wider text-[10px] border-b border-line">
                                                            <th className="px-6 py-3 font-black">Producto</th>
                                                            <th className="px-4 py-3 font-black text-right">Esperado</th>
                                                            <th className="px-4 py-3 font-black text-right">Escaneado</th>
                                                            <th className="px-6 py-3 font-black text-right">Estado</th>
                                                        </tr>
                                                    </thead>
                                                    <tbody className="divide-y divide-line/60">
                                                        {cruceRows.map(row => {
                                                            const falta = row.esperado - row.escaneado;
                                                            return (
                                                                <tr key={row.upc} className="hover:bg-ink/5 transition-colors">
                                                                    <td className="px-6 py-3">
                                                                        <span className="font-bold text-ink block truncate max-w-[340px]" title={row.upc}>{row.nombre}</span>
                                                                        <span className="text-[10px] font-mono text-muted">{row.upc}</span>
                                                                    </td>
                                                                    <td className="px-4 py-3 text-right font-mono font-bold text-ink-soft">{row.esperado}</td>
                                                                    <td className="px-4 py-3 text-right font-mono font-black text-ink">{row.escaneado}</td>
                                                                    <td className="px-6 py-3 text-right">
                                                                        {falta > 0 ? (
                                                                            <span className="text-[10px] font-black uppercase tracking-wider text-amber-700 bg-amber-500/10 border border-amber-500/40 px-2.5 py-1 rounded-md">faltan {falta}</span>
                                                                        ) : falta === 0 ? (
                                                                            <span className="text-[10px] font-black uppercase tracking-wider text-brand-green-ink bg-brand-green/10 border border-brand-green/40 px-2.5 py-1 rounded-md">✓ completo</span>
                                                                        ) : (
                                                                            <span className="text-[10px] font-black uppercase tracking-wider text-red-700 bg-red-500/10 border border-red-500/40 px-2.5 py-1 rounded-md">+{-falta} de más</span>
                                                                        )}
                                                                    </td>
                                                                </tr>
                                                            );
                                                        })}
                                                        {noEsperados.map(u => (
                                                            <tr key={u} className="hover:bg-ink/5 transition-colors bg-red-500/5">
                                                                <td className="px-6 py-3">
                                                                    <span className="font-bold text-red-700 block truncate max-w-[340px]">{productDB[u]?.NOMBRE || 'Producto desconocido'}</span>
                                                                    <span className="text-[10px] font-mono text-muted">{u}</span>
                                                                </td>
                                                                <td className="px-4 py-3 text-right font-mono font-bold text-faint">—</td>
                                                                <td className="px-4 py-3 text-right font-mono font-black text-ink">{escaneadoPorUpc[u]}</td>
                                                                <td className="px-6 py-3 text-right">
                                                                    <span className="text-[10px] font-black uppercase tracking-wider text-red-700 bg-red-500/10 border border-red-500/40 px-2.5 py-1 rounded-md">no esperado</span>
                                                                </td>
                                                            </tr>
                                                        ))}
                                                    </tbody>
                                                </table>
                                            </div>
                                        )}
                                    </>
                                )}
                            </div>
                        </div>
                    </div>
                ) : view === 'STATS' ? (
                    <div className="flex-1 flex flex-col gap-6 w-full animate-in fade-in duration-300 overflow-y-auto pr-2 custom-scrollbar h-full min-h-0">
                        <div className="flex items-center gap-3 text-ink mb-2">
                            <BarChart3 size={24} className="text-brand-blue" />
                            <h2 className="font-display text-2xl tracking-[0.08em] uppercase">Estadísticas</h2>
                        </div>

                        {/* KPI Tiles */}
                        <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-4">
                            <div className="col-span-2 bg-brand-green rounded-3xl p-5 flex flex-col justify-between shadow-[0_12px_32px_rgba(91,202,45,0.35)] min-h-[120px]">
                                <span className="text-[10px] font-black uppercase tracking-[0.14em] text-ink/70">Inversión total (COP)</span>
                                <span className="font-tech text-3xl xl:text-4xl text-ink leading-none">{formatMoney(stats.totalCop, 'COP')}</span>
                                {stats.totalUsd > 0 && (
                                    <span className="text-[10px] font-bold text-ink/60 uppercase tracking-wider mt-1">+ {formatMoney(stats.totalUsd, 'USD')} en sesiones USD</span>
                                )}
                            </div>
                            <div className="glass rounded-3xl p-5 flex flex-col justify-between min-h-[120px]">
                                <span className="text-[10px] font-black uppercase tracking-[0.14em] text-muted">Unidades ingresadas</span>
                                <span className="font-tech text-3xl text-ink leading-none">{stats.totalUnidades.toLocaleString('es-CO')}</span>
                            </div>
                            <div className="glass rounded-3xl p-5 flex flex-col justify-between min-h-[120px]">
                                <span className="text-[10px] font-black uppercase tracking-[0.14em] text-muted">Ingresos guardados</span>
                                <span className="font-tech text-3xl text-ink leading-none">{stats.numSesiones}</span>
                                <span className="text-[10px] font-bold text-brand-green-ink uppercase tracking-wider">{stats.facturadas} facturados en Holded</span>
                            </div>
                            <div className="glass rounded-3xl p-5 flex flex-col justify-between min-h-[120px]">
                                <span className="text-[10px] font-black uppercase tracking-[0.14em] text-muted">Productos en catálogo</span>
                                <span className="font-tech text-3xl text-ink leading-none">{stats.numProductos.toLocaleString('es-CO')}</span>
                            </div>
                            <div className="glass rounded-3xl p-5 flex flex-col justify-between min-h-[120px]">
                                <span className="text-[10px] font-black uppercase tracking-[0.14em] text-muted">Costo prom. / unidad</span>
                                <span className="font-tech text-2xl text-ink leading-none">{formatMoney(Math.round(stats.costoPromedioUnidad), 'COP')}</span>
                            </div>
                            <div className="glass rounded-3xl p-5 flex flex-col justify-between min-h-[120px]">
                                <span className="text-[10px] font-black uppercase tracking-[0.14em] text-muted">Proveedores</span>
                                <span className="font-tech text-3xl text-ink leading-none">{stats.numProveedores}</span>
                            </div>
                        </div>

                        {savedSessions.length === 0 ? (
                            <div className="flex-1 flex flex-col items-center justify-center text-center opacity-40 py-20">
                                <BarChart3 size={48} className="text-faint mb-4" />
                                <p className="text-muted font-bold uppercase tracking-widest">Aún no hay ingresos guardados para analizar</p>
                            </div>
                        ) : (
                        <div className="grid grid-cols-1 xl:grid-cols-2 gap-6 pb-12">
                            {/* Top productos por inversión */}
                            <div className="glass rounded-3xl overflow-hidden xl:col-span-2">
                                <div className="px-6 py-4 border-b border-line flex items-center gap-2">
                                    <PackageCheck size={16} className="text-brand-green-ink" />
                                    <h3 className="font-black text-ink text-sm uppercase tracking-wider">Top productos por inversión</h3>
                                </div>
                                <div className="overflow-x-auto">
                                    <table className="w-full text-left text-sm">
                                        <thead>
                                            <tr className="text-muted uppercase tracking-wider text-[10px] border-b border-line">
                                                <th className="px-6 py-3 font-black">Producto</th>
                                                <th className="px-4 py-3 font-black text-right">Unidades</th>
                                                <th className="px-4 py-3 font-black text-right">Inversión (COP)</th>
                                                <th className="px-6 py-3 font-black w-[30%]">Participación</th>
                                            </tr>
                                        </thead>
                                        <tbody className="divide-y divide-line/60">
                                            {stats.topProductos.map(p => (
                                                <tr key={p.upc} className="hover:bg-ink/5 transition-colors">
                                                    <td className="px-6 py-3">
                                                        <span className="font-bold text-ink block truncate max-w-[380px]" title={p.nombre}>{p.nombre}</span>
                                                        <span className="text-[10px] font-mono text-muted">{p.sku || p.upc}</span>
                                                    </td>
                                                    <td className="px-4 py-3 text-right font-mono font-bold text-ink-soft">{p.unidades.toLocaleString('es-CO')}</td>
                                                    <td className="px-4 py-3 text-right font-mono font-black text-brand-green-ink">{formatMoney(p.cop, 'COP')}</td>
                                                    <td className="px-6 py-3">
                                                        <div className="h-2.5 bg-ink/5 rounded-full overflow-hidden">
                                                            <div className="h-full rounded-full bg-brand-green border border-brand-green-deep/40" style={{ width: `${Math.max(2, (p.cop / stats.maxProductoCop) * 100)}%` }} />
                                                        </div>
                                                    </td>
                                                </tr>
                                            ))}
                                        </tbody>
                                    </table>
                                </div>
                            </div>

                            {/* Por proveedor */}
                            <div className="glass rounded-3xl overflow-hidden">
                                <div className="px-6 py-4 border-b border-line flex items-center gap-2">
                                    <Box size={16} className="text-brand-blue" />
                                    <h3 className="font-black text-ink text-sm uppercase tracking-wider">Inversión por proveedor</h3>
                                </div>
                                <table className="w-full text-left text-sm">
                                    <tbody className="divide-y divide-line/60">
                                        {stats.topProveedores.map(p => (
                                            <tr key={p.nombre} className="hover:bg-ink/5 transition-colors">
                                                <td className="px-6 py-3">
                                                    <span className="font-bold text-ink">{p.nombre}</span>
                                                    <span className="block text-[10px] text-muted font-bold uppercase tracking-wider">{p.sesiones} {p.sesiones === 1 ? 'ingreso' : 'ingresos'} · {p.unidades.toLocaleString('es-CO')} und</span>
                                                </td>
                                                <td className="px-6 py-3 text-right font-mono font-black text-brand-green-ink whitespace-nowrap">{formatMoney(p.cop, 'COP')}</td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            </div>

                            {/* Por categoría */}
                            <div className="glass rounded-3xl overflow-hidden">
                                <div className="px-6 py-4 border-b border-line flex items-center gap-2">
                                    <Tags size={16} className="text-brand-green-ink" />
                                    <h3 className="font-black text-ink text-sm uppercase tracking-wider">Inversión por categoría</h3>
                                </div>
                                <table className="w-full text-left text-sm">
                                    <tbody className="divide-y divide-line/60">
                                        {stats.topCategorias.map(c => (
                                            <tr key={c.nombre} className="hover:bg-ink/5 transition-colors">
                                                <td className="px-6 py-3">
                                                    <span className="font-bold text-ink">{c.nombre}</span>
                                                    <span className="block text-[10px] text-muted font-bold uppercase tracking-wider">{c.unidades.toLocaleString('es-CO')} und</span>
                                                </td>
                                                <td className="px-6 py-3 text-right font-mono font-black text-brand-green-ink whitespace-nowrap">{formatMoney(c.cop, 'COP')}</td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            </div>

                            {/* Últimos ingresos */}
                            <div className="glass rounded-3xl overflow-hidden xl:col-span-2">
                                <div className="px-6 py-4 border-b border-line flex items-center gap-2">
                                    <History size={16} className="text-brand-blue" />
                                    <h3 className="font-black text-ink text-sm uppercase tracking-wider">Últimos ingresos</h3>
                                </div>
                                <div className="overflow-x-auto">
                                    <table className="w-full text-left text-sm">
                                        <thead>
                                            <tr className="text-muted uppercase tracking-wider text-[10px] border-b border-line">
                                                <th className="px-6 py-3 font-black">Lote</th>
                                                <th className="px-4 py-3 font-black">Proveedor</th>
                                                <th className="px-4 py-3 font-black text-right">Unidades</th>
                                                <th className="px-4 py-3 font-black text-right">Valor</th>
                                                <th className="px-6 py-3 font-black text-right">Holded</th>
                                            </tr>
                                        </thead>
                                        <tbody className="divide-y divide-line/60">
                                            {stats.ultimosIngresos.map(s => (
                                                <tr key={s.id} className="hover:bg-ink/5 transition-colors cursor-pointer" onClick={() => navigateTo('HISTORY')}>
                                                    <td className="px-6 py-3 font-mono font-black text-ink">{s.lote}</td>
                                                    <td className="px-4 py-3 font-bold text-ink-soft">{s.proveedor || '---'}</td>
                                                    <td className="px-4 py-3 text-right font-mono font-bold text-ink-soft">{s.totalUnidades}</td>
                                                    <td className="px-4 py-3 text-right font-mono font-black text-brand-green-ink whitespace-nowrap">{formatMoney(s.costoTotalCOP, s.monedaBase)}</td>
                                                    <td className="px-6 py-3 text-right">
                                                        {s.holdedInvoiceNum ? (
                                                            <span className="inline-flex items-center gap-1 text-[10px] font-black text-brand-green-ink bg-brand-green/10 border border-brand-green/40 px-2 py-0.5 rounded-md uppercase tracking-wider"><CheckCircle size={10} /> {s.holdedInvoiceNum}</span>
                                                        ) : (
                                                            <span className="text-[10px] font-bold text-faint uppercase tracking-wider">Sin factura</span>
                                                        )}
                                                    </td>
                                                </tr>
                                            ))}
                                        </tbody>
                                    </table>
                                </div>
                            </div>
                        </div>
                        )}
                    </div>
                ) : view === 'HISTORY' ? (
                    <div className="flex-1 flex flex-col gap-6 w-full animate-in fade-in duration-300 overflow-y-auto pr-2 custom-scrollbar h-full min-h-0">
                        <div className="flex items-center gap-3 text-ink mb-2">
                            <History size={24} className="text-brand-blue" />
                            <h2 className="font-display text-2xl tracking-[0.08em] uppercase">Historial de Ingresos</h2>
                        </div>

                        {savedSessions.length === 0 ? (
                            <div className="flex-1 flex flex-col items-center justify-center text-center opacity-40">
                                <FolderOpen size={48} className="text-faint mb-4" />
                                <p className="text-muted font-bold uppercase tracking-widest">No hay sesiones guardadas en el dispositivo</p>
                            </div>
                        ) : (
                            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-6">
                                {savedSessions.map(session => (
                                    <div key={session.id} className="glass rounded-3xl p-6 flex flex-col gap-4 hover:shadow-[0_14px_40px_rgba(58,82,218,0.16)] transition-all group">
                                        <div className="flex justify-between items-start gap-3">
                                            <div className="min-w-0">
                                                <h3 className="font-tech text-xl text-ink tracking-[0.02em] leading-none mb-2 truncate" title={session.lote}>{session.lote}</h3>
                                                <p className="text-muted text-[11px] font-mono">{session.fecha}</p>
                                            </div>
                                            {session.proveedor && (
                                                <span className="shrink-0 text-[10px] bg-brand-blue/10 border border-brand-blue/30 text-brand-blue px-2.5 py-1 rounded-lg font-black uppercase tracking-wider max-w-[45%] truncate" title={session.proveedor}>
                                                    {session.proveedor}
                                                </span>
                                            )}
                                        </div>

                                        {/* Datos clave */}
                                        <div className="grid grid-cols-2 gap-3 my-1">
                                            <div className="bg-white/60 border border-white/80 rounded-2xl px-4 py-3 flex flex-col shadow-sm">
                                                <span className="text-[9px] font-black uppercase tracking-[0.14em] text-muted">Unidades</span>
                                                <span className="font-tech text-2xl text-ink leading-none mt-1.5">{session.totalUnidades}</span>
                                            </div>
                                            <div className="bg-white/60 border border-white/80 rounded-2xl px-4 py-3 flex flex-col shadow-sm">
                                                <span className="text-[9px] font-black uppercase tracking-[0.14em] text-muted">Escaneos</span>
                                                <span className="font-tech text-2xl text-ink leading-none mt-1.5">{session.totalRecords}</span>
                                            </div>
                                            <div className="col-span-2 bg-brand-green/10 border border-brand-green/40 rounded-2xl px-4 py-3 flex items-center justify-between gap-2">
                                                <span className="text-[9px] font-black uppercase tracking-[0.14em] text-brand-green-ink/80">Valor ({session.monedaBase})</span>
                                                <span className="font-tech text-xl text-brand-green-ink leading-none whitespace-nowrap">
                                                    {formatMoney(
                                                        session.monedaBase === 'COP'
                                                            ? session.costoTotalCOP
                                                            : (session.records || []).reduce((acc, r) => acc + (r.Moneda === 'USD' ? ((r.CostoUnitario || 0) * (r.Cantidad || 0)) : (r.TasaCambio > 0 ? (r.CostoTotalCOP || 0) / r.TasaCambio : 0)), 0),
                                                        session.monedaBase
                                                    )}
                                                </span>
                                            </div>
                                        </div>

                                        {session.monedaBase === 'COP' && (
                                            <button
                                                onClick={() => handleCreateHoldedInvoice(session)}
                                                disabled={holdedInvoicingId === session.id}
                                                className={`w-full flex items-center justify-center gap-2 py-2.5 rounded-xl border transition-colors font-bold text-xs uppercase tracking-wider disabled:opacity-60 disabled:cursor-wait ${
                                                    session.holdedInvoiceNum
                                                        ? 'bg-brand-green/10 border-brand-green/50 text-brand-green-ink hover:bg-brand-green/20'
                                                        : 'bg-brand-blue/10 border-brand-blue/40 text-brand-blue hover:bg-brand-blue hover:text-white'
                                                }`}
                                                title={session.holdedInvoiceNum ? `Factura ${session.holdedInvoiceNum} ya creada en Holded (clic para crear otra)` : 'Crear factura de compra en Holded'}
                                            >
                                                {holdedInvoicingId === session.id ? (
                                                    <><RefreshCw size={14} className="animate-spin" /> Creando factura...</>
                                                ) : session.holdedInvoiceNum ? (
                                                    <><CheckCircle size={14} /> Holded: {session.holdedInvoiceNum}</>
                                                ) : (
                                                    <><CloudLightning size={14} /> Crear factura de compra en Holded</>
                                                )}
                                            </button>
                                        )}

                                        <div className="flex gap-2 mt-auto pt-4 border-t border-line">
                                            <button
                                                onClick={() => loadSessionForEditing(session)}
                                                className="flex-1 flex items-center justify-center gap-2 bg-field hover:bg-ink hover:text-white text-ink-soft py-2 rounded-xl transition-colors font-bold text-xs uppercase"
                                            >
                                                <ScanLine size={14} /> Reabrir
                                            </button>
                                            <button
                                                onClick={() => copySessionToClipboard(session)}
                                                className="flex-1 flex items-center justify-center gap-2 bg-brand-green/15 hover:bg-brand-green text-brand-green-ink hover:text-ink py-2 rounded-xl border border-brand-green/40 transition-colors font-bold text-xs uppercase"
                                                title="Copiar las filas (fecha → proveedor) para pegar en Excel"
                                            >
                                                <ClipboardPaste size={14} /> Copiar
                                            </button>
                                            <button
                                                onClick={() => exportToExcel(session.records, session.lote, session.proveedor, false)}
                                                className="px-3 flex items-center justify-center bg-field hover:bg-brand-green/15 text-muted hover:text-brand-green-ink py-2 rounded-xl border border-transparent transition-colors"
                                                title="Descargar archivo Excel"
                                            >
                                                <FileDown size={14} />
                                            </button>
                                            <button
                                                onClick={() => {
                                                    if (confirm(`¿Eliminar la sesión "${session.lote}" permanentemente?`)) {
                                                        setSavedSessions(prev => prev.filter(s => s.id !== session.id));
                                                        showToast("Sesión eliminada", "success");
                                                    }
                                                }}
                                                className="px-3 flex items-center justify-center bg-field hover:bg-red-500/15 text-muted hover:text-red-600 py-2 rounded-xl border border-transparent transition-colors"
                                                title="Eliminar del dispositivo"
                                            >
                                                <Trash2 size={14} />
                                            </button>
                                        </div>
                                    </div>
                                ))}
                            </div>
                        )}

                        {/* Espaciado Inferior y Créditos */}
                        <div className="mt-8 pb-12 flex flex-col items-center justify-center opacity-40 hover:opacity-100 transition-opacity flex-shrink-0">
                            <p className="text-[9px] font-black text-muted tracking-[0.3em] uppercase mb-1">INGRESADOS V1.0</p>
                            <p className="text-[10px] font-bold text-muted tracking-widest flex items-center gap-1.5 uppercase">
                                Creado por <span className="text-white bg-black px-2 py-0.5 rounded border border-line">Hacheverso</span>
                            </p>
                        </div>
                    </div>
                ) : view === 'PRODUCTS' ? (
                    <div className="flex-1 flex flex-col gap-6 w-full animate-in fade-in duration-300 overflow-y-auto pr-2 custom-scrollbar h-full min-h-0">
                        <div className="flex items-center justify-between mb-2 gap-4 flex-wrap">
                            <div className="flex items-center gap-3 text-ink">
                                <PackageCheck size={24} className="text-brand-blue" />
                                <h2 className="font-display text-2xl tracking-[0.08em] uppercase">Catálogo de Productos Maestro</h2>
                            </div>
                            <div className="flex items-center gap-3 flex-1 justify-end">
                                <div className="flex-1 max-w-md relative">
                                    <Search size={18} className="absolute left-4 top-1/2 -translate-y-1/2 text-muted" />
                                    <input
                                        type="text"
                                        value={productSearchTerm}
                                        onChange={(e) => setProductSearchTerm(e.target.value)}
                                        placeholder="Buscar por UPC o Nombre..."
                                        className="w-full bg-field border border-line rounded-xl pl-12 pr-4 py-3 outline-none focus:ring-1 focus:ring-brand-blue transition-all font-medium text-ink placeholder-faint shadow-inner"
                                    />
                                </div>
                                <button
                                    onClick={async () => {
                                        const totalProducts = Object.keys(productDB).length;
                                        if (totalProducts === 0) {
                                            showToast("El catálogo ya está vacío.", "info");
                                            return;
                                        }
                                        if (!confirm(`⚠️ PELIGRO: ¿Estás seguro de eliminar los ${totalProducts} productos del catálogo?\n\nEsta acción eliminará TODOS los productos de la base de datos en la nube.\n\nNo se puede deshacer.`)) return;
                                        if (!confirm(`ÚLTIMA CONFIRMACIÓN: Vas a borrar ${totalProducts} productos permanentemente. ¿Continuar?`)) return;

                                        try {
                                            const res = await fetch('/api/products?upc=ALL', { method: 'DELETE' });
                                            const data = await res.json();
                                            if (data.success) {
                                                setProductDB({});
                                                localStorage.removeItem('scanner_product_db');
                                                showToast(`🗑 Catálogo vaciado: ${data.count} productos eliminados de la nube.`, 'success');
                                            } else {
                                                showToast("Error al vaciar: " + data.error, "error");
                                            }
                                        } catch (err) {
                                            console.error("Error vaciando catálogo:", err);
                                            showToast("Error de conexión al intentar vaciar el catálogo.", "error");
                                        }
                                    }}
                                    className="flex items-center gap-2 px-5 py-3 bg-field border border-line hover:border-red-500/50 hover:bg-red-500/10 text-muted hover:text-red-600 rounded-xl transition-all text-[10px] font-bold uppercase tracking-widest shrink-0"
                                    title="Eliminar todos los productos del catálogo"
                                >
                                    <Eraser size={16} /> Vaciar Catálogo
                                </button>
                            </div>
                        </div>

                        {Object.keys(productDB).length === 0 ? (
                            <div className="flex-1 flex flex-col items-center justify-center text-center opacity-40">
                                <Database size={48} className="text-faint mb-4" />
                                <p className="text-muted font-bold uppercase tracking-widest">El catálogo está vacío.</p>
                            </div>
                        ) : (
                            <div className="glass rounded-3xl overflow-hidden flex-shrink-0">
                                <div className="overflow-x-auto min-w-full">
                                    <table className="w-full text-left border-collapse">
                                        <thead>
                                            <tr className="bg-brand-blue/10 text-muted uppercase tracking-widest text-[10px] sm:text-xs">
                                                <th className="px-6 py-4 font-black w-24 text-center">Foto</th>
                                                <th className="px-6 py-4 font-black">UPC</th>
                                                <th className="px-6 py-4 font-black">Nombre</th>
                                                <th className="px-6 py-4 font-black">SKU</th>
                                                <th className="px-6 py-4 font-black">Categoría</th>
                                                <th className="px-6 py-4 font-black text-right min-w-[120px]">Acciones</th>
                                            </tr>
                                        </thead>
                                        <tbody className="divide-y divide-line text-ink-soft">
                                            {Object.values(productDB)
                                                .filter(p => {
                                                    if (!p.UPC) return false; // Skip products without barcode
                                                    if (!productSearchTerm) return true;
                                                    const term = productSearchTerm.toLowerCase();
                                                    return p.NOMBRE.toLowerCase().includes(term) || p.UPC.includes(term) || (p.CATEGORIA || '').toLowerCase().includes(term);
                                                })
                                                .map((prod, idx) => (
                                                <tr key={prod.UPC || `product-${idx}`} className="hover:bg-ink/5 transition-colors group">
                                                    <td className="px-6 py-3">
                                                        <div className="w-12 h-12 bg-white rounded flex items-center justify-center border border-line-strong overflow-hidden mx-auto">
                                                            {prod.IMAGEN && (prod.IMAGEN.startsWith('http') || prod.IMAGEN.startsWith('data:')) ? (
                                                                <img src={prod.IMAGEN} alt={prod.NOMBRE} className="max-w-full max-h-full object-contain" />
                                                            ) : (
                                                                <ImageIcon size={16} className="text-muted" />
                                                            )}
                                                        </div>
                                                    </td>
                                                    <td className="px-6 py-4 font-mono text-brand-blue font-bold">{prod.UPC}</td>
                                                    <td className="px-6 py-4 font-bold max-w-xs truncate" title={prod.NOMBRE}>{prod.NOMBRE}</td>
                                                    <td className="px-6 py-4 text-xs tracking-wider opacity-60 font-mono">{prod.SKU || '---'}</td>
                                                    <td className="px-6 py-4">
                                                        {prod.CATEGORIA ? (
                                                            <span className="inline-flex items-center gap-1.5 bg-brand-green/10 text-brand-green-ink border border-brand-green/30 px-2.5 py-1 rounded-lg text-[10px] font-bold uppercase tracking-wider">
                                                                <Tags size={11} /> {prod.CATEGORIA}
                                                            </span>
                                                        ) : (
                                                            <span className="text-faint text-xs">---</span>
                                                        )}
                                                    </td>
                                                    <td className="px-6 py-4 text-right">
                                                        <div className="flex justify-end gap-2 opacity-100 sm:opacity-50 group-hover:opacity-100 transition-opacity">
                                                            <button 
                                                                onClick={() => {
                                                                    setNewProductCondicion((prod.SKU || '').endsWith('-U') ? 'U' : (prod.SKU || '').endsWith('-O') ? 'O' : 'N'); setNewProductForm({ UPC: prod.UPC, NOMBRE: prod.NOMBRE, SKU: prod.SKU || '', IMAGEN: prod.IMAGEN || '', CATEGORIA: prod.CATEGORIA || '' });
                                                                    setPhotoInfo(null); setShowNewProductModal(true);
                                                                }} 
                                                                className="p-2 bg-page hover:bg-brand-blue/20 text-muted hover:text-brand-blue rounded-lg transition-colors border border-line shadow-sm"
                                                                title="Editar Nombre / Foto"
                                                            >
                                                                <Settings2 size={16} />
                                                            </button>
                                                            <button 
                                                                onClick={async () => {
                                                                    if (!confirm(`⚠️ ¿Estás seguro de eliminar "${prod.NOMBRE || prod.UPC}" [${prod.UPC}]?\n\nSe borrará de INGRESADOS y TAMBIÉN de Holded.\n\nEsta acción no se puede deshacer.`)) return;
                                                                    const quitarLocal = () => setProductDB(prev => {
                                                                        const updated = { ...prev };
                                                                        delete updated[prod.UPC];
                                                                        return updated;
                                                                    });
                                                                    try {
                                                                        const res = await fetch(`/api/products?upc=${encodeURIComponent(prod.UPC)}&holded=1`, { method: 'DELETE' });
                                                                        const data = await res.json().catch(() => ({}));
                                                                        if (res.ok && data.success) {
                                                                            const n = data.holded?.deleted ?? 0;
                                                                            showToast(n > 0 ? `Producto eliminado de INGRESADOS y de Holded (${n})` : "Producto eliminado de INGRESADOS (no estaba en Holded)", "success");
                                                                            quitarLocal();
                                                                            return;
                                                                        }
                                                                        // Holded falló: nada se borró todavía. Ofrecer borrar solo localmente.
                                                                        const motivo = data.error || `HTTP ${res.status}`;
                                                                        if (confirm(`No se pudo eliminar en Holded:\n${motivo}\n\n¿Deseas eliminarlo SOLO de INGRESADOS? (quedará en Holded)`)) {
                                                                            const res2 = await fetch(`/api/products?upc=${encodeURIComponent(prod.UPC)}`, { method: 'DELETE' });
                                                                            if (res2.ok) { showToast("Producto eliminado solo de INGRESADOS", "success"); quitarLocal(); }
                                                                            else showToast("Error eliminando en INGRESADOS", "error");
                                                                        }
                                                                    } catch (e) {
                                                                        showToast("Error eliminando", "error");
                                                                    }
                                                                }} 
                                                                className="p-2 bg-page hover:bg-red-500/15 text-muted hover:text-red-600 rounded-lg transition-colors border border-line shadow-sm"
                                                                title="Eliminar de INGRESADOS y de Holded"
                                                            >
                                                                <Trash2 size={16} />
                                                            </button>
                                                        </div>
                                                    </td>
                                                </tr>
                                            ))}
                                        </tbody>
                                    </table>
                                </div>
                            </div>
                        )}

                        {/* Espaciado Inferior y Créditos */}
                        <div className="mt-8 pb-12 flex flex-col items-center justify-center opacity-40 hover:opacity-100 transition-opacity flex-shrink-0">
                            <p className="text-[9px] font-black text-muted tracking-[0.3em] uppercase mb-1">INGRESADOS V1.0</p>
                            <p className="text-[10px] font-bold text-muted tracking-widest flex items-center gap-1.5 uppercase">
                                Creado por <span className="text-white bg-black px-2 py-0.5 rounded border border-line">Hacheverso</span>
                            </p>
                        </div>
                    </div>
                ) : (
                    <>
                        {/* Left Panel: Inputs (Dark UI Mode) */}
                        <div className="w-full xl:w-[600px] flex flex-col gap-6 flex-shrink-0 animate-in slide-in-from-left-4 duration-300 xl:h-full xl:min-h-0 xl:overflow-y-auto custom-scrollbar pr-1">

                            {/* Top Split Section: Total (Left) + Currency (Center) + Controls (Right) */}
                            <div className="flex gap-4 min-h-[120px] shrink-0">
                                {/* Total Ingresado — con meta del ingreso opcional (cruce) */}
                                <div className={`flex-1 min-w-0 rounded-3xl p-5 flex flex-col justify-between relative overflow-hidden group transition-colors duration-500 ${
                                    metaTotal !== null && totalUnits >= metaTotal
                                        ? 'bg-brand-green text-ink shadow-[0_10px_30px_rgba(91,202,45,0.4)]'
                                        : 'bg-brand-blue text-white shadow-[0_10px_30px_rgba(58,82,218,0.25)]'
                                }`}>
                                    <div className="absolute top-0 right-0 w-64 h-64 bg-ink/5 rounded-full transform translate-x-1/3 -translate-y-1/3 group-hover:bg-ink/10 transition-colors"></div>
                                    <div className="flex items-start justify-between relative z-10">
                                        <span className="text-[9px] font-bold uppercase tracking-[0.2em] opacity-70">Total Ingresado</span>
                                        <button
                                            onClick={() => { setMetaTotalInput(metaTotal !== null ? String(metaTotal) : ''); setShowMetaModal(true); }}
                                            className="opacity-60 hover:opacity-100 transition-opacity"
                                            title={metaTotal !== null ? `Meta: ${metaTotal} unidades — clic para editar` : 'Definir meta del ingreso (cruce de mercancía)'}
                                        >
                                            <Target size={16} />
                                        </button>
                                    </div>
                                    <div className="flex items-baseline gap-2 relative z-10 mt-auto">
                                        {metaTotal !== null ? (
                                            <>
                                                <span className="font-tech text-4xl md:text-5xl leading-none drop-shadow-md">{totalUnits}</span>
                                                <span className="font-tech text-2xl leading-none opacity-70">/ {metaTotal}</span>
                                                {totalUnits > metaTotal && (
                                                    <span className="text-[10px] font-black uppercase tracking-wider bg-amber-500 text-ink px-2 py-0.5 rounded-md">+{totalUnits - metaTotal} de más</span>
                                                )}
                                            </>
                                        ) : (
                                            <>
                                                <span className="font-tech text-6xl leading-none drop-shadow-md">{totalUnits}</span>
                                                <span className="text-lg font-black uppercase tracking-widest leading-none drop-shadow-md opacity-80">UND</span>
                                            </>
                                        )}
                                    </div>
                                    {metaTotal !== null && (
                                        <div className="relative z-10 mt-2 h-1.5 bg-ink/15 rounded-full overflow-hidden">
                                            <div className="h-full bg-white/90 rounded-full transition-all duration-300" style={{ width: `${Math.min(100, (totalUnits / Math.max(1, metaTotal)) * 100)}%` }} />
                                        </div>
                                    )}
                                </div>

                                {/* CURRENCY SELECTOR — Prominent Card */}
                                <div className={`w-[180px] rounded-3xl p-4 flex flex-col justify-between border-2 transition-all duration-300 relative overflow-hidden ${
                                    currency === 'USD'
                                        ? 'bg-gradient-to-br from-brand-green/15 to-transparent border-brand-green/40 shadow-[0_0_25px_rgba(91,202,45,0.15)]'
                                        : 'bg-gradient-to-br from-brand-blue/10 to-transparent border-brand-blue/40 shadow-[0_0_25px_rgba(58,82,218,0.12)]'
                                }`}>
                                    <div className="flex flex-col gap-1 relative z-10">
                                        <span className="text-[9px] font-black uppercase tracking-[0.2em] text-muted">Moneda</span>
                                        <span className={`text-2xl font-black tracking-wider leading-none ${currency === 'USD' ? 'text-brand-green-ink' : 'text-brand-blue'}`}>
                                            {currency}
                                        </span>
                                        <span className="text-[8px] font-bold uppercase tracking-widest text-faint mt-0.5">
                                            {currency === 'USD' ? 'Solo dólares' : 'USD → COP'}
                                        </span>
                                    </div>

                                    {/* Toggle Buttons */}
                                    <div className="flex gap-1.5 mt-3 relative z-10">
                                        <button
                                            onClick={() => setCurrency('USD')}
                                            className={`flex-1 py-2 rounded-xl text-[10px] font-black uppercase tracking-wider transition-all duration-200 ${
                                                currency === 'USD'
                                                    ? 'bg-brand-green/15 text-brand-green-ink border border-brand-green/40 shadow-[0_0_10px_rgba(91,202,45,0.2)]'
                                                    : 'bg-ink/5 text-faint border border-transparent hover:text-muted hover:bg-ink/5'
                                            }`}
                                        >
                                            USD
                                        </button>
                                        <button
                                            onClick={() => setCurrency('COP')}
                                            className={`flex-1 py-2 rounded-xl text-[10px] font-black uppercase tracking-wider transition-all duration-200 ${
                                                currency === 'COP'
                                                    ? 'bg-brand-blue/20 text-brand-blue border border-brand-blue/30 shadow-[0_0_10px_rgba(58,82,218,0.15)]'
                                                    : 'bg-ink/5 text-faint border border-transparent hover:text-muted hover:bg-ink/5'
                                            }`}
                                        >
                                            COP
                                        </button>
                                    </div>

                                    {/* TRM Input — Only visible in COP mode */}
                                    <div className={`transition-all duration-300 overflow-hidden relative z-10 ${currency === 'COP' ? 'max-h-[50px] opacity-100 mt-2' : 'max-h-0 opacity-0 mt-0'}`}>
                                        <div className="flex items-center gap-1.5 bg-ink/20 rounded-lg px-2 py-1.5 border border-brand-blue/20">
                                            <span className="text-[8px] font-bold text-brand-blue/60 uppercase tracking-widest">TRM</span>
                                            <input
                                                type="number"
                                                value={exchangeRate}
                                                onChange={(e) => setExchangeRate(e.target.value)}
                                                onWheel={(e) => e.currentTarget.blur()}
                                                onFocus={(e) => e.target.select()}
                                                className="bg-transparent text-sm font-black text-brand-blue outline-none w-full text-center font-mono [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                                                placeholder="4000"
                                            />
                                        </div>
                                    </div>

                                    {/* Decorative glow */}
                                    <div className={`absolute -bottom-6 -right-6 w-24 h-24 rounded-full blur-2xl ${
                                        currency === 'USD' ? 'bg-emerald-500/10' : 'bg-brand-blue/10'
                                    }`} />
                                </div>

                                {/* Controls Vertical Stack */}
                                <div className="w-[180px] flex flex-col gap-3">
                                    <button onClick={() => { setMode('UPC_SERIAL'); upcRef.current?.focus(); }} className={`flex-1 flex gap-3 items-center justify-center rounded-2xl border transition-all duration-300 ${mode === 'UPC_SERIAL' ? 'bg-brand-blue/10 border-brand-blue/30 text-brand-blue shadow-[inset_0_0_20px_rgba(58,82,218,0.10)]' : 'bg-card border-line text-muted hover:text-ink-soft shadow-sm'}`}>
                                        <ScanLine size={18} className={mode === 'UPC_SERIAL' ? 'opacity-100' : 'opacity-40'} />
                                        <div className="flex flex-col items-start leading-none text-left">
                                            <span className={`text-xs font-black uppercase tracking-widest ${mode === 'UPC_SERIAL' ? 'text-brand-blue' : 'text-muted'}`}>Serializado</span>
                                            <span className="text-[8px] uppercase font-bold tracking-widest opacity-60 mt-1 text-muted">UNO A UNO (F1)</span>
                                        </div>
                                    </button>
                                    <button onClick={() => { setMode('MASSIVE'); upcRef.current?.focus(); }} className={`flex-1 flex gap-3 items-center justify-center rounded-2xl border transition-all duration-300 ${mode === 'MASSIVE' ? 'bg-brand-blue/10 border-brand-blue/30 text-brand-blue shadow-[inset_0_0_20px_rgba(58,82,218,0.10)]' : 'bg-card border-line text-muted hover:text-ink-soft shadow-sm'}`}>
                                        <Layers size={18} className={mode === 'MASSIVE' ? 'opacity-100' : 'opacity-40'} />
                                        <div className="flex flex-col items-start leading-none text-left">
                                            <span className={`text-xs font-black uppercase tracking-widest ${mode === 'MASSIVE' ? 'text-brand-blue' : 'text-muted'}`}>Masivo</span>
                                            <span className="text-[8px] uppercase font-bold tracking-widest opacity-60 mt-1 text-muted">CANTIDAD (F2)</span>
                                        </div>
                                    </button>
                                </div>
                            </div>

                            {/* Big Dark Canvas Box (Ghost Input) */}
                            <div className={`flex-1 glass rounded-3xl p-6 flex flex-col items-center justify-center relative min-h-[440px] shrink-0 transition-all duration-300 group overflow-hidden ${isFlashing && scanStatus === 'success' ? 'ring-2 ring-brand-green/60 bg-brand-green/10' : ''} ${isFlashing && scanStatus === 'error' ? 'ring-2 ring-red-500/50 bg-red-500/10' : ''}`}>

                                {/* Tarjeta de Producto Reconocido (Oculta el input visualmente cuando hay match) */}
                                {matchedProduct ? (
                                    <div className="absolute inset-0 flex flex-col items-center justify-center pointer-events-none p-6 z-30 bg-white/70 backdrop-blur-xl rounded-3xl overflow-y-auto custom-scrollbar">
                                        <div className="flex flex-col items-center gap-4 text-center mt-auto mb-auto animate-in slide-in-from-bottom-4 duration-300 w-full">
                                            {matchedProduct.IMAGEN && (matchedProduct.IMAGEN.startsWith('http') || matchedProduct.IMAGEN.startsWith('data:')) && (
                                                <div className="w-[220px] h-[220px] md:w-[260px] md:h-[260px] rounded-2xl overflow-hidden bg-white border border-line shadow-[0_10px_30px_rgba(23,28,20,0.10)] p-3 flex items-center justify-center shrink-0">
                                                    {/* eslint-disable-next-line @next/next/no-img-element */}
                                                    <img src={matchedProduct.IMAGEN} alt={matchedProduct.NOMBRE} className="w-full h-full object-contain" />
                                                </div>
                                            )}
                                            <h2 className="text-2xl md:text-3xl font-black text-ink leading-tight uppercase">{matchedProduct.NOMBRE}</h2>
                                            <span className="text-brand-blue font-mono text-lg md:text-xl tracking-widest">{matchedProduct.UPC}</span>
                                            {matchedProduct.SKU && (
                                                <span className="text-muted font-mono text-xs tracking-wider">SKU: {matchedProduct.SKU}</span>
                                            )}
                                        </div>
                                    </div>
                                ) : unknownUpc ? (
                                    <div className="absolute inset-0 flex flex-col items-center justify-center p-6 z-30 bg-white/70 backdrop-blur-xl rounded-3xl animate-in slide-in-from-bottom-4 duration-300">
                                        <div className="flex flex-col items-center gap-5 text-center">
                                            <div className="w-20 h-20 rounded-2xl bg-amber-500/10 border-2 border-amber-500/30 flex items-center justify-center animate-pulse">
                                                <AlertTriangle size={40} className="text-amber-600" />
                                            </div>
                                            <h2 className="text-xl md:text-2xl font-black text-amber-600 uppercase tracking-wider">Producto No Encontrado</h2>
                                            <span className="text-ink font-mono text-2xl md:text-3xl tracking-widest font-black">{unknownUpc}</span>
                                            <p className="text-muted text-xs font-bold uppercase tracking-widest">¿Deseas crear este producto?</p>
                                            <div className="flex gap-3 pointer-events-auto">
                                                <button
                                                    onClick={() => {
                                                        setNewProductCondicion('N'); setNewProductForm({ UPC: unknownUpc, NOMBRE: '', SKU: '', IMAGEN: '', CATEGORIA: '' });
                                                        setPhotoInfo(null); setShowNewProductModal(true);
                                                        setUnknownUpc(null);
                                                        setTimeout(() => modalNameRef.current?.focus(), 100);
                                                    }}
                                                    className="px-8 py-3 bg-amber-500 hover:bg-amber-400 text-ink font-black text-sm uppercase tracking-widest rounded-xl transition-all shadow-lg shadow-amber-500/20 hover:shadow-amber-500/40 hover:scale-105"
                                                >
                                                    <PlusCircle size={16} className="inline mr-2" />
                                                    Crear Producto
                                                </button>
                                                <button
                                                    onClick={() => {
                                                        setUnknownUpc(null);
                                                        setUpc("");
                                                        upcRef.current?.focus();
                                                    }}
                                                    className="px-6 py-3 bg-field hover:bg-ink text-ink-soft hover:text-white font-black text-sm uppercase tracking-widest rounded-xl border border-line hover:border-line-strong transition-all"
                                                >
                                                    Ignorar
                                                </button>
                                            </div>
                                        </div>
                                    </div>
                                ) : null}



                                {/* Input Real y Visible */}
                                <div className="w-full flex items-center justify-center z-20">
                                    <input
                                        ref={upcRef}
                                        type="text"
                                        value={upc}
                                        onChange={(e) => { setUpc(e.target.value); setMatchedProduct(null); setUnknownUpc(null); }}
                                        onKeyDown={(e) => handleKeyDown(e, 'upc')}

                                        className="w-full bg-transparent outline-none text-center text-4xl md:text-5xl font-black tracking-widest uppercase text-ink placeholder-faint"
                                        placeholder="ESPERANDO UPC..."
                                        autoFocus
                                    />
                                </div>

                                {/* Bottom Label Absoluto */}
                                <span className="absolute bottom-8 text-faint font-bold tracking-[0.2em] uppercase text-[10px]">Paso 1: Identificar Producto</span>

                                {/* Usado / sin UPC: genera un código interno y abre el formulario */}
                                {!matchedProduct && !unknownUpc && (
                                    <button
                                        onClick={(e) => { e.stopPropagation(); iniciarProductoSinUpc('U'); }}
                                        className="absolute top-6 left-1/2 -translate-x-1/2 whitespace-nowrap flex items-center gap-2 px-4 py-2.5 rounded-xl bg-brand-blue/10 hover:bg-brand-blue hover:text-white text-brand-blue border border-brand-blue/30 text-[10px] font-black uppercase tracking-widest transition-colors z-30"
                                        title="Producto usado, open box o sin código de barras: genera un UPC interno automáticamente"
                                    >
                                        <PlusCircle size={14} /> Usado / sin UPC
                                    </button>
                                )}

                                {/* Candado Fijo Esquina Derecha */}
                                <button
                                    onClick={(e) => { e.stopPropagation(); setKeepUpc(!keepUpc); }}
                                    className={`absolute top-6 right-6 p-3 rounded-xl transition-all flex items-center justify-center z-30 ${keepUpc ? 'bg-brand-blue text-white shadow-lg' : 'bg-ink/10 text-muted hover:text-ink-soft'}`}
                                    title="Fijar este UPC para múltiples escaneos continuos"
                                >
                                    {keepUpc ? <Lock size={16} /> : <Unlock size={16} />}
                                </button>

                                {/* Botón Borrar (ESC) Esquina Izquierda */}
                                {upc && (
                                    <button
                                        onClick={(e) => { e.stopPropagation(); setUpc(""); setMatchedProduct(null); setKeepUpc(false); upcRef.current?.focus(); }}
                                        className="absolute top-6 left-6 p-3 rounded-xl transition-all flex items-center justify-center z-30 bg-ink/10 text-muted hover:text-red-600 hover:bg-ink/30"
                                        title="Borrar UPC (ESC)"
                                    >
                                        <X size={16} />
                                    </button>
                                )}
                            </div>

                            {/* Inputs Flotantes/Ocultos para Serial y QTY (Aparecen si Masivo o Serializado lo requiere) */}
                            <div className="flex gap-4 shrink-0 pb-6 lg:pb-0">
                                {mode === 'UPC_SERIAL' && (
                                    <div className="flex-1">
                                        <input ref={serialRef} type="text" value={serial} onChange={(e) => setSerial(e.target.value)} onKeyDown={(e) => handleKeyDown(e, 'serial')} className="w-full bg-card border border-line-strong rounded-2xl px-5 py-4 outline-none focus:ring-1 focus:ring-brand-blue focus:border-brand-blue transition-all font-mono text-xl tracking-widest text-brand-blue placeholder-faint text-center uppercase" placeholder="ESCANEAR SERIAL AQUÍ" />
                                    </div>
                                )}
                                {mode === 'MASSIVE' && (
                                    <div className="flex-1 flex gap-4">
                                        <input ref={qtyRef} type="number" value={qty} onChange={(e) => setQty(e.target.value)} onWheel={(e) => e.currentTarget.blur()} onKeyDown={(e) => handleKeyDown(e, 'qty')} min="1" max="10000" className="w-[120px] bg-field border border-line rounded-2xl px-5 py-4 outline-none focus:ring-1 focus:ring-brand-blue transition-all font-sans text-2xl font-black text-center text-ink placeholder-faint" placeholder="1" />
                                        <button onClick={addRecord} className="flex-1 bg-brand-blue hover:bg-brand-blue-hover text-white font-bold py-4 px-4 rounded-2xl transition-all text-sm uppercase tracking-widest shadow-lg shadow-brand-blue/20 flex items-center justify-center gap-2">
                                            <PackageCheck size={20} /> Ingresar
                                        </button>
                                    </div>
                                )}
                            </div>

                        </div>

                        {/* Right Panel: Historial Reciente (Dark Terminal Grid) */}
                        <div className="flex-1 flex flex-col glass rounded-3xl relative overflow-hidden h-[600px] lg:h-full lg:max-h-[calc(100vh-120px)] min-h-0 shrink-0">

                            {/* Header (Top) */}
                            <div className="flex justify-between items-center px-8 py-6 border-b border-line/70 bg-transparent shrink-0">
                                <h2 className="text-ink font-black tracking-[0.2em] text-sm flex items-center gap-3">
                                    <History size={18} className="text-muted" /> HISTORIAL RECIENTE
                                </h2>
                                <div className="flex items-center gap-2 flex-wrap justify-end">
                                    {records.length > 0 && (gruposSinCosto.length > 0 ? (
                                        <button onClick={saltarAlSiguienteSinCosto} className="flex items-center gap-2 text-amber-700 bg-amber-500/10 border border-amber-500/40 hover:bg-amber-500/20 px-4 py-2 rounded-xl text-[10px] font-black uppercase tracking-widest transition-colors" title="Ir al siguiente producto sin costo">
                                            <DollarSign size={13} /> Faltan {gruposSinCosto.length} por costear →
                                        </button>
                                    ) : (
                                        <span className="flex items-center gap-2 text-brand-green-ink bg-brand-green/10 border border-brand-green/40 px-4 py-2 rounded-xl text-[10px] font-black uppercase tracking-widest">
                                            <CheckCircle size={13} /> Todo costeado
                                        </span>
                                    ))}
                                    {records.length > 0 && (
                                        <button onClick={saveCurrentSessionToHistory} className="flex items-center gap-2 text-white transition-all px-5 py-2 bg-brand-blue hover:bg-brand-blue-hover rounded-xl text-[10px] font-bold uppercase tracking-widest shadow-[0_4px_14px_rgba(58,82,218,0.35)] hover:shadow-[0_6px_20px_rgba(58,82,218,0.45)] active:scale-95">
                                            <Save size={14} /> Guardar
                                        </button>
                                    )}
                                    <button onClick={() => setDeleteConfirm({ id: 'all', type: 'session' })} className="flex items-center gap-2 text-muted hover:text-red-600 transition-all px-4 py-2 bg-field rounded-xl hover:bg-red-500/10 border border-line hover:border-red-500/30 text-[10px] font-bold uppercase tracking-widest">
                                        <Trash2 size={14} /> Vaciar Todo
                                    </button>
                                </div>
                            </div>

                            {/* Cruce de mercancía (informativo) */}
                            {Object.keys(metaItems).length > 0 && (
                                <div className="px-6 py-4 border-b border-line/70 bg-brand-blue/5 shrink-0 max-h-[240px] overflow-y-auto custom-scrollbar">
                                    <div className="flex items-center justify-between gap-2 mb-3 flex-wrap">
                                        <span className="text-[10px] font-black uppercase tracking-[0.14em] text-ink flex items-center gap-2"><Target size={13} className="text-brand-blue" /> Cruce de mercancía</span>
                                        <span className="text-[10px] font-bold uppercase tracking-wider text-muted">
                                            {cruceCompletos}/{cruceRows.length} completos{noEsperados.length > 0 ? ` · ${noEsperados.length} no esperados` : ''}
                                        </span>
                                    </div>
                                    <div className="flex flex-col gap-1.5">
                                        {cruceRows.map(row => {
                                            const falta = row.esperado - row.escaneado;
                                            return (
                                                <div key={row.upc} className="flex items-center justify-between gap-3 text-xs">
                                                    <span className="font-bold text-ink-soft truncate flex-1" title={row.upc}>{row.nombre}</span>
                                                    <span className="font-mono font-black text-ink whitespace-nowrap">{row.escaneado}/{row.esperado}</span>
                                                    {falta > 0 ? (
                                                        <span className="text-[9px] font-black uppercase tracking-wider text-amber-700 bg-amber-500/10 border border-amber-500/40 px-2 py-0.5 rounded-md whitespace-nowrap">faltan {falta}</span>
                                                    ) : falta === 0 ? (
                                                        <span className="text-[9px] font-black uppercase tracking-wider text-brand-green-ink bg-brand-green/10 border border-brand-green/40 px-2 py-0.5 rounded-md whitespace-nowrap">✓ completo</span>
                                                    ) : (
                                                        <span className="text-[9px] font-black uppercase tracking-wider text-red-700 bg-red-500/10 border border-red-500/40 px-2 py-0.5 rounded-md whitespace-nowrap">+{-falta} de más</span>
                                                    )}
                                                </div>
                                            );
                                        })}
                                        {noEsperados.map(u => (
                                            <div key={u} className="flex items-center justify-between gap-3 text-xs">
                                                <span className="font-bold text-red-700 truncate flex-1" title={u}>{productDB[u]?.NOMBRE || u}</span>
                                                <span className="font-mono font-black text-ink whitespace-nowrap">{escaneadoPorUpc[u]}</span>
                                                <span className="text-[9px] font-black uppercase tracking-wider text-red-700 bg-red-500/10 border border-red-500/40 px-2 py-0.5 rounded-md whitespace-nowrap">no esperado</span>
                                            </div>
                                        ))}
                                    </div>
                                </div>
                            )}

                            {/* Dynamic List */}
                            <div className="flex-1 overflow-y-auto min-h-0 p-4 md:p-6 space-y-4 pb-8 custom-scrollbar">
                                {groupedRecords.length === 0 ? (
                                    <div className="h-full flex flex-col items-center justify-center opacity-40">
                                        <Box size={48} className="text-faint mb-4" />
                                        <span className="font-bold tracking-widest uppercase text-sm text-muted">Sesión Vacía</span>
                                    </div>
                                ) : (
                                    groupedRecords.map((group, groupIndex) => (
                                        <div key={`${group.UPC}-${groupIndex}`} className={`bg-transparent border rounded-2xl p-5 md:p-6 flex flex-col relative overflow-hidden transition-all duration-300 ${groupIndex === 0 ? 'border-brand-blue/30 bg-brand-blue/5' : 'border-line opacity-70 hover:opacity-100'}`}>

                                            {/* Borde luminiscente izquierdo (Solo en el producto activo/más reciente) */}
                                            {groupIndex === 0 && (
                                                <div className="absolute left-0 top-0 bottom-0 w-1 bg-brand-blue shadow-[0_0_10px_rgba(58,82,218,0.7)]"></div>
                                            )}

                                            {/* Titulo y Badge con Imagen */}
                                            <div className="flex gap-4 items-start mb-5 pl-2 relative">
                                                {/* Contenedor de Imagen */}
                                                <div className="w-[90px] h-[90px] flex-shrink-0 bg-white rounded-xl border-2 border-line overflow-hidden flex items-center justify-center p-2 relative z-10 shadow-lg">
                                                    {group.Records[0]?.Imagen ? (
                                                        <img src={group.Records[0].Imagen} alt="Product" className="w-full h-full object-contain" />
                                                    ) : (
                                                        <ImageIcon className="text-ink-soft w-10 h-10 opacity-50" />
                                                    )}
                                                </div>

                                                <div className="flex flex-col pr-4 flex-1">
                                                    <h3 className="text-ink font-black text-sm md:text-base uppercase tracking-widest leading-tight">{group.Nombre}</h3>
                                                    <span className="text-muted font-bold text-[10px] tracking-widest uppercase mt-1 flex gap-2">
                                                        <span>{group.UPC}</span>
                                                        <span className="opacity-50">#{groupedRecords.length - groupIndex}</span>
                                                    </span>

                                                    {/* Costo Maestro Retroactivo */}
                                                    <div className="mt-3 flex flex-col gap-1.5">
                                                        <div className="flex items-center gap-2">
                                                            <div className="bg-field border border-line px-3 py-1.5 rounded-lg flex items-center gap-2">
                                                                <DollarSign size={16} className="text-muted" />
                                                                <input
                                                                    type="number"
                                                                    placeholder="0"
                                                                    data-cost-index={groupIndex}
                                                                    className="bg-transparent text-brand-green-ink font-mono font-black outline-none w-[120px] text-base md:text-lg [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                                                                    value={group.Records[0]?.CostoUnitario === 0 && !group.Records[0].CostoTotalCOP ? "" : group.Records[0]?.CostoUnitario}
                                                                    onChange={(e) => handleUpdateUpcCost(group.UPC, e.target.value)}
                                                                    onBlur={() => checkCostoAtipico(group.UPC)}
                                                                    onWheel={(e) => e.currentTarget.blur()}
                                                                    onKeyDown={(e) => {
                                                                        if (e.key === 'Enter') {
                                                                            e.preventDefault();
                                                                            const next = document.querySelector(`[data-cost-index="${groupIndex + 1}"]`) as HTMLInputElement;
                                                                            if (next) next.focus();
                                                                            else (e.target as HTMLInputElement).blur();
                                                                        }
                                                                    }}
                                                                />
                                                            </div>
                                                            <span className="text-[10px] uppercase font-bold tracking-widest text-faint border border-line px-3 py-1.5 rounded">Costo Unit / USD</span>
                                                        </div>

                                                            {/* UI Inteligencia de Precios — Último Ingreso Histórico */}
                                                        <div className="flex items-center gap-3 pl-1 flex-wrap">
                                                            {/* Equivalencia Directa a COP — solo en modo COP */}
                                                            {(group.Records[0]?.Moneda === 'COP' && group.Records[0]?.CostoUnitario > 0) && (
                                                                <span className="text-[10px] font-mono text-muted font-medium">
                                                                    ≈ {formatMoney((group.Records[0].CostoUnitario * (parseFloat(exchangeRate) || 1)), 'COP')}
                                                                </span>
                                                            )}

                                                            {/* Último Costo Histórico en USD — Siempre visible */}
                                                            {(() => {
                                                                const currentInputCost = Number(group.Records[0]?.CostoUnitario) || 0;
                                                                const lastSavedCost = productDB[group.UPC]?.LastCost || 0;
                                                                const lastAtRaw = productDB[group.UPC]?.LastCostAt;
                                                                const lastAt = lastAtRaw ? new Date(lastAtRaw) : null;
                                                                const fechaTxt = lastAt && !isNaN(lastAt.getTime())
                                                                    ? ` · ${String(lastAt.getDate()).padStart(2, '0')}/${String(lastAt.getMonth() + 1).padStart(2, '0')}/${lastAt.getFullYear()}`
                                                                    : '';

                                                                // No hay historial: primer ingreso
                                                                if (lastSavedCost === 0) {
                                                                    return (
                                                                        <span className="text-[10px] font-bold tracking-widest uppercase flex items-center gap-1.5 text-muted bg-field px-3 py-1 rounded-lg border border-line">
                                                                            ✦ Primer ingreso
                                                                        </span>
                                                                    );
                                                                }

                                                                // Hay historial pero no se ha ingresado costo aún
                                                                if (currentInputCost === 0) {
                                                                    return (
                                                                        <button type="button" onClick={() => { handleUpdateUpcCost(group.UPC, String(lastSavedCost)); showToast(`Costo aplicado: USD $${lastSavedCost}`, 'success'); }} title="Clic para usar este costo" className="text-[10px] font-bold tracking-widest uppercase flex items-center gap-1.5 text-amber-700 bg-amber-500/10 hover:bg-amber-500/25 px-3 py-1 rounded-lg border border-amber-500/30 cursor-pointer transition-colors">
                                                                            Último: USD ${lastSavedCost}{fechaTxt} ⤶
                                                                        </button>
                                                                    );
                                                                }

                                                                const diff = currentInputCost - lastSavedCost;
                                                                const pctChange = (diff / lastSavedCost) * 100;

                                                                if (diff > 0) {
                                                                    return (
                                                                        <button type="button" onClick={() => { handleUpdateUpcCost(group.UPC, String(lastSavedCost)); showToast(`Costo aplicado: USD $${lastSavedCost}`, 'success'); }} title="Clic para usar el costo anterior" className="text-[10px] font-bold tracking-widest uppercase flex items-center gap-1.5 text-red-700 bg-red-500/10 hover:bg-red-500/20 px-3 py-1 rounded-lg border border-red-500/30 cursor-pointer transition-colors">
                                                                            Último: USD ${lastSavedCost}{fechaTxt} <ArrowUpRight size={12} strokeWidth={3} /> +{pctChange.toFixed(0)}%
                                                                        </button>
                                                                    );
                                                                } else if (diff < 0) {
                                                                    return (
                                                                        <button type="button" onClick={() => { handleUpdateUpcCost(group.UPC, String(lastSavedCost)); showToast(`Costo aplicado: USD $${lastSavedCost}`, 'success'); }} title="Clic para usar el costo anterior" className="text-[10px] font-bold tracking-widest uppercase flex items-center gap-1.5 text-brand-green-ink bg-brand-green/10 hover:bg-brand-green/25 px-3 py-1 rounded-lg border border-brand-green/40 cursor-pointer transition-colors">
                                                                            Último: USD ${lastSavedCost}{fechaTxt} <ArrowDownRight size={12} strokeWidth={3} /> {pctChange.toFixed(0)}%
                                                                        </button>
                                                                    );
                                                                } else {
                                                                    return (
                                                                        <button type="button" onClick={() => { handleUpdateUpcCost(group.UPC, String(lastSavedCost)); showToast(`Costo aplicado: USD $${lastSavedCost}`, 'success'); }} title="Clic para usar el costo anterior" className="text-[10px] font-bold tracking-widest uppercase flex items-center gap-1.5 text-muted bg-field hover:bg-line px-3 py-1 rounded-lg border border-line cursor-pointer transition-colors">
                                                                            Último: USD ${lastSavedCost}{fechaTxt} — Igual
                                                                        </button>
                                                                    );
                                                                }
                                                            })()}
                                                        </div>
                                                    </div>

                                                </div>

                                                {/* Total Units Badge Neon */}
                                                <div className={`rounded-2xl px-5 py-3 flex flex-col items-center justify-center flex-shrink-0 ${groupIndex === 0 ? 'bg-brand-blue shadow-[0_4px_18px_rgba(58,82,218,0.35)]' : 'bg-field border border-line'}`}>
                                                    <span className={`font-black text-2xl leading-none ${groupIndex === 0 ? 'text-white' : 'text-ink-soft'}`}>{group.TotalUnidades}</span>
                                                    <span className={`font-bold text-[9px] uppercase tracking-widest mt-1 ${groupIndex === 0 ? 'text-white/80' : 'text-faint'}`}>UND</span>
                                                </div>
                                            </div>

                                            <div className="flex flex-wrap gap-2 pl-2 mt-2 items-end">
                                                {group.Records.map((r, itemIndex) => {
                                                    const isMostRecentScanned = groupIndex === 0 && itemIndex === group.Records.length - 1;
                                                    return (
                                                        <div key={r.ID} className={`group/tag flex items-center rounded-xl border transition-all duration-300 max-w-full ${
                                                            isMostRecentScanned
                                                                ? 'bg-brand-blue text-white shadow-[0_4px_18px_rgba(58,82,218,0.4)] border-transparent scale-[1.05] animate-pulse gap-4 px-6 py-4'
                                                                : 'bg-field border-line text-muted hover:border-line-strong hover:text-ink gap-3 px-4 py-2.5'
                                                        }`}>
                                                            <span className={`font-mono font-black tracking-widest uppercase break-all truncate ${
                                                                isMostRecentScanned ? 'text-xl md:text-2xl' : 'text-xs'
                                                            }`}>
                                                                {r.Serial || `MASIVO x${r.Cantidad}`}
                                                            </span>
                                                            {condicionDeRegistro(r) && (
                                                                <button
                                                                    onClick={(e) => { e.stopPropagation(); imprimirTirilla(r); }}
                                                                    className={`flex-shrink-0 transition-colors ${isMostRecentScanned ? 'text-white/80 hover:text-white' : 'text-brand-blue hover:text-brand-blue-hover'}`}
                                                                    title={`Imprimir tirilla (${condicionDeRegistro(r)}) con código y serial`}
                                                                >
                                                                    <Printer size={isMostRecentScanned ? 18 : 14} strokeWidth={2.5} />
                                                                </button>
                                                            )}
                                                            <button onClick={(e) => handleDeleteRecord(r.ID, e)} className={`flex-shrink-0 transition-opacity ${isMostRecentScanned ? 'opacity-100 text-white/70 hover:text-white' : 'opacity-0 group-hover/tag:opacity-100 hover:text-red-600'}`}>
                                                                <X size={isMostRecentScanned ? 18 : 14} strokeWidth={3} />
                                                            </button>
                                                        </div>
                                                    );
                                                })}
                                            </div>
                                        </div>
                                    ))
                                )}
                            </div>

                        </div>
                    </>
                )}
            </main>
        </div>
    );
}
