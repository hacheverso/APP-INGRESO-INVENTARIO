"use client";

import { useMemo, useState, type KeyboardEvent, type Ref } from 'react';

const normalize = (value: string) => value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim();

export function suggestedProductNames(names: string[], value: string) {
    const query = normalize(value);
    if (!query) return [];
    const terms = query.split(/\s+/);
    const candidates = new Map<string, string>();
    for (const name of names) {
        const key = normalize(name);
        if (key !== query && terms.every(term => key.includes(term)) && !candidates.has(key)) {
            candidates.set(key, name.trim());
        }
    }
    return [...candidates].sort(([a], [b]) =>
        Number(b.startsWith(query)) - Number(a.startsWith(query)) || a.localeCompare(b, 'es', { numeric: true })
    ).slice(0, 8).map(([, name]) => name);
}

export default function ProductNameField({ inputRef, names, value, onChange, onKeyDown, inputClass, labelClass }: {
    inputRef: Ref<HTMLInputElement>;
    names: string[];
    value: string;
    onChange: (name: string) => void;
    onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => void;
    inputClass: string;
    labelClass: string;
}) {
    const [expanded, setExpanded] = useState(false);
    const [highlight, setHighlight] = useState(-1);
    const suggestions = useMemo(() => suggestedProductNames(names, value), [names, value]);
    const open = expanded && suggestions.length > 0;
    const active = open && highlight >= 0 && highlight < suggestions.length ? highlight : -1;
    const select = (name: string) => {
        onChange(name);
        setExpanded(false);
        setHighlight(-1);
    };

    return <div>
        <label htmlFor="new-product-name" className={labelClass}>Nombre del Producto *</label>
        <div className="relative">
            <input id="new-product-name" ref={inputRef} type="text" role="combobox"
                aria-autocomplete="list" aria-expanded={open}
                aria-controls={open ? "existing-product-names" : undefined}
                aria-activedescendant={active >= 0 ? `existing-product-name-${active}` : undefined}
                autoComplete="off" value={value} placeholder="Descripción exacta..."
                className={`${inputClass} md:pr-24`}
                onFocus={() => setExpanded(true)}
                onBlur={() => { setExpanded(false); setHighlight(-1); }}
                onChange={e => { onChange(e.target.value); setExpanded(true); setHighlight(-1); }}
                onKeyDown={e => {
                    if (e.nativeEvent.isComposing) return;
                    if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && suggestions.length) {
                        e.preventDefault();
                        setExpanded(true);
                        const direction = e.key === 'ArrowDown' ? 1 : -1;
                        const next = active === -1 ? (direction === 1 ? 0 : suggestions.length - 1) : (active + direction + suggestions.length) % suggestions.length;
                        setHighlight(next);
                        requestAnimationFrame(() => document.getElementById(`existing-product-name-${next}`)?.scrollIntoView({ block: 'nearest' }));
                    } else if (e.key === 'Enter' && active >= 0) {
                        e.preventDefault();
                        select(suggestions[active]);
                    } else if (e.key === 'Escape' && open) {
                        e.preventDefault();
                        setExpanded(false);
                        setHighlight(-1);
                    } else {
                        onKeyDown(e);
                    }
                }}
            />
            <span className="absolute right-4 top-1/2 -translate-y-1/2 text-[9px] text-muted font-bold uppercase tracking-widest hidden md:block pointer-events-none">Auto SKU ✓</span>
        </div>
        {open && <ul id="existing-product-names" role="listbox" aria-label="Nombres de productos existentes"
            className="mt-1 max-h-32 overflow-y-auto overscroll-contain rounded-xl border border-line bg-card shadow-sm">
            {suggestions.map((name, i) => <li id={`existing-product-name-${i}`} key={name} role="option"
                aria-selected={i === active}
                className={`cursor-pointer px-3 py-2.5 text-sm text-ink hover:bg-field ${i === active ? 'bg-field' : ''}`}
                onPointerDown={e => e.preventDefault()} onClick={() => select(name)}>{name}</li>)}
        </ul>}
    </div>;
}
