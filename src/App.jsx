// @ts-nocheck
import { useState, useEffect, useMemo, useCallback, useRef, Fragment } from 'react';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { auth, googleProvider, db } from './firebase.js';
import {
  signInWithPopup,
  onAuthStateChanged,
  signOut,
} from 'firebase/auth';
import {
  doc,
  setDoc,
  getDoc,
  onSnapshot,
  collection,
  addDoc,
  updateDoc,
  deleteDoc,
  query,
  where,
  getDocs,
  arrayUnion,
  arrayRemove,
  writeBatch,
} from 'firebase/firestore';

/* ── Data ── */
const CATS = {
  gasto: [
    {
      n: 'Alimentación',
      i: '🍽️',
      s: [
        'Supermercado',
        'Restaurantes',
        'Delivery',
        'Café',
        'Kiosco',
        'Otros',
      ],
    },
    {
      n: 'Vivienda',
      i: '🏠',
      s: [
        'Alquiler',
        'Expensas',
        'Servicios',
        'Internet',
        'Mantenimiento',
        'Otros',
      ],
    },
    {
      n: 'Transporte',
      i: '🚗',
      s: [
        'Combustible',
        'Transporte público',
        'Uber/Cabify',
        'Patente',
        'Seguro',
        'Otros',
      ],
    },
    {
      n: 'Bienestar',
      i: '🧘',
      s: ['Gimnasio', 'Salud', 'Farmacia', 'Educación', 'Otros'],
    },
    {
      n: 'Entretenimiento',
      i: '🎉',
      s: ['Salidas', 'Salida amigos', 'Salida pareja', 'Streaming', 'Hobbies', 'Vacaciones', 'Otros'],
    },
    {
      n: 'Viajes',
      i: '✈️',
      s: ['Pasajes', 'Alojamiento', 'Traslados', 'Comidas', 'Excursiones', 'Compras', 'Seguro de viaje', 'Otros'],
    },
    {
      n: 'Compras',
      i: '🛍️',
      s: ['Ropa', 'Electrónica', 'Hogar', 'Mascotas', 'Otros'],
    },
    {
      n: 'Obligaciones',
      i: '📋',
      s: ['Monotributo', 'IIBB', 'Seguros', 'Cuotas', 'Deudas', 'Otros'],
    },
    {
      n: 'Negocio',
      i: '🧑‍💻',
      s: ['IA', 'Aplicaciones', 'Otros'],
    },
    {
      n: 'Tarjetas',
      i: '💳',
      s: ['Resumen', 'Cuotas', 'Intereses', 'Mantenimiento', 'Otros'],
    },
  ],
  ingreso: [
    {
      n: 'Trabajo',
      i: '💼',
      s: ['Clientes', 'Sueldo', 'Consultoría', 'Proyectos', 'Otros'],
    },
    {
      n: 'Inversiones',
      i: '📈',
      s: ['Rendimientos', 'Dividendos', 'Cripto', 'Otros'],
    },
    { n: 'Otros', i: '💰', s: ['Ventas', 'Reembolsos', 'Regalos', 'Otros'] },
  ],
  ahorro: [
    {
      n: 'Dólares',
      i: '💵',
      s: ['Compra USD', 'Caja de ahorro USD', 'Efectivo USD', 'Otros'],
    },
    {
      n: 'Inversiones',
      i: '📈',
      s: ['Plazo fijo', 'Acciones', 'Cripto', 'Fondos', 'Bonos', 'Otros'],
    },
    {
      n: 'Reserva',
      i: '🏦',
      s: ['Fondo emergencia', 'Meta', 'Caja de ahorro', 'Otros'],
    },
  ],
};

// Combina las categorías fijas con las personalizadas del usuario
function getCats(type, customCats) {
  const base = (CATS[type] || []).map((c) => ({ ...c, s: [...c.s] }));
  const custom = (customCats && customCats[type]) || [];
  custom.forEach((cc) => {
    if (!cc || !cc.n) return;
    const ex = base.find((c) => c.n === cc.n);
    if (ex) {
      (cc.s || []).forEach((sub) => {
        if (sub && !ex.s.includes(sub)) ex.s.push(sub);
      });
    } else {
      base.push({ n: cc.n, i: cc.i || '🏷️', s: [...(cc.s || [])], custom: true });
    }
  });
  return base;
}

// Gastos de viaje (cargados en un viaje o con categoría Viajes): van en su
// propio apartado y no se mezclan con las categorías de la vida diaria
const TRIP_CAT = 'Viajes';
const isTripTx = (t) => !!t.trip || t.cat === TRIP_CAT;

// Mes anterior en formato AAAA-MM
const prevMk = (k) => {
  let [y, m] = k.split('-').map(Number);
  m -= 1;
  if (m < 1) {
    m = 12;
    y -= 1;
  }
  return `${y}-${String(m).padStart(2, '0')}`;
};
// Mes siguiente en formato AAAA-MM
const nextMk = (k) => {
  let [y, m] = k.split('-').map(Number);
  m += 1;
  if (m > 12) {
    m = 1;
    y += 1;
  }
  return `${y}-${String(m).padStart(2, '0')}`;
};
// Suscripciones: se cobran solas, no se controlan como servicios a pagar
const isSuscTx = (t) => {
  const s = (v) => (v || '').toLowerCase();
  return t.susc === true || s(t.cat).includes('suscripci') || s(t.sub).includes('suscripci');
};
// Vencimientos de servicios (gastos recurrentes mensuales, sin suscripciones):
// por cada serie, el día de vencimiento, si ya se pagó este mes y qué meses
// quedaron sin pagar desde que se cargó por primera vez. Un mes cuenta como
// impago si no tiene una instancia tildada (no pendiente) y no se marcó como
// "no correspondía" (skipMonths). El mes actual recién cuenta cuando venció.
// Hasta noviembre 2026 está todo pagado (confirmado), así que los impagos se
// cuentan recién desde DUES_FROM.
const DUES_FROM = '2026-12';
function serviceDues(txs, today = td()) {
  const todayKey = mk(today);
  const todayDay = Number(today.slice(8, 10));
  const series = {};
  txs.forEach((t) => {
    if (t.type === 'gasto' && t.recurring && t.serieId) (series[t.serieId] = series[t.serieId] || []).push(t);
  });
  const out = [];
  Object.values(series).forEach((list) => {
    const tpl = list.reduce((a, b) => (String(b.date) > String(a.date) ? b : a));
    if (tpl.paused || isSuscTx(tpl) || (tpl.freq && tpl.freq !== 'mensual')) return;
    const paidM = new Set(list.filter((t) => !t.pending).map((t) => mk(t.date)));
    const skip = new Set(list.flatMap((t) => t.skipMonths || []));
    const due = Number(tpl.dueDay) || Number(String(tpl.date).slice(8, 10)) || 1;
    const unpaid = [];
    let k = list.map((t) => mk(t.date)).sort()[0];
    for (let i = 0; k <= todayKey && i < 36; i++, k = nextMk(k)) {
      if (k < DUES_FROM || paidM.has(k) || skip.has(k)) continue;
      if (k === todayKey && due >= todayDay) continue;
      unpaid.push(k);
    }
    out.push({ tpl, due, unpaid, paidNow: paidM.has(todayKey) || skip.has(todayKey) });
  });
  return out;
}
// "Sep" o "Sep 2025" si no es del año en curso
const mkLabel = (k, today = td()) => {
  const [y, m] = k.split('-');
  return MO[Number(m) - 1] + (y !== today.slice(0, 4) ? ` ${y}` : '');
};

const MO = [
  'Ene',
  'Feb',
  'Mar',
  'Abr',
  'May',
  'Jun',
  'Jul',
  'Ago',
  'Sep',
  'Oct',
  'Nov',
  'Dic',
];
const MOF = [
  'Enero',
  'Febrero',
  'Marzo',
  'Abril',
  'Mayo',
  'Junio',
  'Julio',
  'Agosto',
  'Septiembre',
  'Octubre',
  'Noviembre',
  'Diciembre',
];
function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}
function mk(d) {
  // Si es texto AAAA-MM-DD, tomar el mes directo (evita corrimiento por zona horaria)
  if (typeof d === 'string') {
    const m = d.match(/^(\d{4})-(\d{2})/);
    if (m) return `${m[1]}-${m[2]}`;
  }
  const x = new Date(d);
  return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}`;
}
// Convierte lo tipeado en el campo de monto a número: acepta tanto un
// número simple como una cuenta sin resolver (ej: "1500+300*2") si el
// usuario no tocó "=" en la calculadora del monto.
function evalAmount(raw) {
  const s = String(raw).replace(/,/g, '.').trim();
  if (!s) return NaN;
  if (!/^[0-9+\-*/.() ]+$/.test(s)) return NaN;
  try {
    const result = Function('"use strict";return (' + s + ')')();
    return Number.isFinite(result) ? result : NaN;
  } catch {
    return NaN;
  }
}
function fmt(a, c) {
  const s = Math.abs(a).toLocaleString('es-AR', {
    minimumFractionDigits: 0,
    maximumFractionDigits: 0,
  });
  return c === 'USD' ? `US$ ${s}` : `$ ${s}`;
}
function fmtS(a, c) {
  // Antes abreviaba a k/M; ahora siempre muestra el monto completo.
  return fmt(a, c);
}
// Achica la tipografía de números grandes (balance) según la cantidad de
// dígitos, para que los montos completos (sin abreviar) siempre entren.
function bigNumSize(text, mob) {
  const digits = String(text).replace(/\D/g, '').length;
  if (digits >= 10) return mob ? 16 : 24;
  if (digits >= 9) return mob ? 19 : 27;
  if (digits >= 8) return mob ? 22 : 30;
  if (digits >= 7) return mob ? 26 : 34;
  return mob ? 30 : 42;
}
// Igual que bigNumSize pero para números chicos (ej: fila Ingresos/Gastos/
// Ahorro), con un tamaño base menor y piso de legibilidad.
function smallNumSize(text, mob) {
  const digits = String(text).replace(/\D/g, '').length;
  const base = mob ? 16 : 19;
  if (digits >= 10) return mob ? 10 : 12;
  if (digits >= 9) return mob ? 11 : 13;
  if (digits >= 8) return mob ? 12 : 15;
  if (digits >= 7) return mob ? 13 : 16;
  return base;
}
// Fecha de HOY según Argentina (Mendoza/Buenos Aires, UTC-3), no UTC ni la
// zona del dispositivo: toISOString() usa UTC y puede dar el día siguiente
// pasadas las ~21hs en Argentina.
function td() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Argentina/Buenos_Aires',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}
// Cargos de un mes: toda compra SUELTA con tarjeta de crédito (pago único o
// en cuotas) recién se factura en el resumen del mes SIGUIENTE al de la
// compra, nunca en el mismo mes en que se cargó.
// afterVencimiento=true además excluye esos cargos sueltos cuyo día
// aproximado de vencimiento todavía no llegó (para que el balance/gastado
// real recién los descuente cuando efectivamente tocaría pagarlos).
// Los recurrentes con tarjeta (ej: Sportclub) NO se corren de mes ni se
// esperan a un vencimiento: se descuentan directo el mes en que se tildan
// (que es cuando queda cargada la instancia con esa fecha).
// Saldo de ahorro por persona y bolsillo (general / fondo de emergencia):
// lo que cada uno ahorró menos los gastos que pagó con ese ahorro (fromSav)
function savingsByMember(txs, cur, fallbackName, excludeId) {
  const out = {};
  const who = (t) => t.member || t.createdByName || fallbackName || 'Vos';
  const get = (w) => (out[w] = out[w] || { general: 0, efund: 0 });
  txs.forEach((t) => {
    if (t.cur !== cur || t.pending || (excludeId && t.id === excludeId)) return;
    if (t.type === 'ahorro') {
      const ef = t.efund ? Math.min(t.amt, t.efundAmt ?? t.amt) : 0;
      const b = get(who(t));
      b.efund += ef;
      b.general += t.amt - ef;
    } else if (t.type === 'gasto' && t.fromSav) {
      get(who(t))[t.fromSav === 'efund' ? 'efund' : 'general'] -= t.amt;
    }
  });
  return out;
}

function chargesForMonth(txs, monthKey, cards = [], afterVencimiento = false) {
  const [my, mm] = monthKey.split('-').map(Number);
  const today = new Date();
  const out = [];
  for (const t of txs) {
    if (t.pay === 'credito' && !t.recurring) {
      const n = t.cuotas > 1 ? t.cuotas : 1;
      let [sy, sm, sd] = String(t.date).slice(0, 10).split('-').map(Number);
      sm += 1;
      if (sm > 12) {
        sm = 1;
        sy += 1;
      }
      const idx = (my - sy) * 12 + (mm - sm);
      if (idx >= 0 && idx < n) {
        if (afterVencimiento) {
          const card = cards.find((c) => c.name === t.card);
          const vencDay = card && Number(card.vencimiento) > 0 ? Number(card.vencimiento) : null;
          if (vencDay && today < new Date(my, mm - 1, vencDay)) continue;
        }
        out.push({
          ...t,
          amt: n > 1 ? Math.round((t.amt / n) * 100) / 100 : t.amt,
          cuotaInfo: n > 1 ? `${idx + 1}/${n}` : undefined,
        });
      }
    } else if (mk(t.date) === monthKey) {
      out.push(t);
    }
  }
  return out;
}

/* ── CSV import helpers ── */
const COL_ALIASES = {
  tipo: ['tipo', 'type', 'movimiento'],
  fecha: ['fecha', 'date', 'dia', 'día', 'fecha operacion', 'fecha operación'],
  monto: ['monto', 'importe', 'amount', 'valor', 'total', 'precio'],
  categoria: ['categoria', 'categoría', 'rubro', 'category'],
  subcategoria: ['subcategoria', 'subcategoría', 'subrubro'],
  concepto: ['concepto', 'titulo', 'título', 'nombre'],
  descripcion: [
    'descripcion', 'descripción', 'detalle', 'nota',
    'observacion', 'observación', 'desc',
  ],
  moneda: ['moneda', 'currency', 'divisa'],
  medio_pago: [
    'medio_pago', 'medio de pago', 'método de pago', 'metodo de pago',
    'pago', 'metodo', 'método', 'forma de pago', 'medio',
  ],
  member: [
    'quién pagó', 'quien pago', 'quien_pago', 'miembro', 'pagado por',
    'a quién ingresó', 'a quien ingreso', 'quién', 'quien', 'persona',
  ],
};

// Equivalencias de categorías de otras apps → categorías de miplata
const CAT_MAP = {
  movilidad: 'Transporte',
  transporte: 'Transporte',
  recreación: 'Entretenimiento',
  recreacion: 'Entretenimiento',
  ocio: 'Entretenimiento',
  entretenimiento: 'Entretenimiento',
};

function pad2(n) {
  return String(n).padStart(2, '0');
}

function parseAmount(s) {
  if (s == null) return NaN;
  let v = String(s).replace(/[^\d.,-]/g, '');
  if (!v) return NaN;
  if (v.includes('.') && v.includes(',')) {
    // El último separador es el decimal
    if (v.lastIndexOf(',') > v.lastIndexOf('.'))
      v = v.replace(/\./g, '').replace(',', '.');
    else v = v.replace(/,/g, '');
  } else if (v.includes(',')) {
    v = v.replace(',', '.');
  } else if ((v.match(/\./g) || []).length > 1) {
    v = v.replace(/\./g, '');
  }
  const n = parseFloat(v);
  return isNaN(n) ? NaN : Math.round(Math.abs(n) * 100) / 100;
}

// Palabras conocidas → categoría y subcategoría, para el clasificador gratis
// por palabras clave (sin IA). Palabra completa; con "*" al final alcanza con
// que empiece así (ej: "verduler*" → verdulería, verdulero). Solo se usa si la
// categoría/subcategoría existe en la lista del usuario.
const KEYWORD_SUBS = {
  gasto: {
    'Alimentación': {
      'Supermercado': ['super', 'supermercado', 'súper', 'carrefour', 'coto', 'jumbo', 'changomas', 'vital', 'makro', 'mayorista', 'verduler*', 'verdura*', 'carnicer*', 'almacen', 'almacén', 'dietetica', 'dietética', 'panaderia', 'panadería', 'fiambreria', 'fiambrería', 'compras del mes'],
      'Restaurantes': ['restaurant*', 'resto', 'parrilla', 'pizzeria', 'pizzería', 'sushi', 'almuerzo', 'cena', 'bodegon', 'bodegón', 'hamburguesa*'],
      'Delivery': ['delivery', 'pedidosya', 'pedidos ya', 'rappi'],
      'Café': ['cafe', 'café', 'cafeteria', 'cafetería', 'starbucks', 'havanna', 'merienda'],
      'Kiosco': ['kiosco', 'golosina*', 'cigarrillos', 'puchos'],
    },
    'Vivienda': {
      'Alquiler': ['alquiler'],
      'Expensas': ['expensas'],
      'Servicios': ['luz', 'gas', 'agua', 'edemsa', 'ecogas', 'aysam', 'edenor', 'edesur', 'metrogas', 'aysa', 'celular', 'telefono', 'teléfono'],
      'Internet': ['internet', 'wifi', 'fibertel', 'telecentro'],
      'Mantenimiento': ['plomero', 'electricista', 'ferreteria', 'ferretería', 'arreglo*', 'pintura'],
    },
    'Transporte': {
      'Combustible': ['nafta', 'combustible', 'gasoil', 'ypf', 'shell', 'axion', 'cargar nafta'],
      'Transporte público': ['colectivo', 'bondi', 'sube', 'subte', 'tren', 'micro'],
      'Uber/Cabify': ['uber', 'cabify', 'didi', 'taxi', 'remis'],
      'Patente': ['patente'],
      'Seguro': ['seguro del auto', 'seguro auto'],
      'Otros': ['peaje', 'estacionamiento'],
    },
    'Bienestar': {
      'Gimnasio': ['gimnasio', 'gym', 'sportclub', 'pilates', 'yoga', 'crossfit'],
      'Salud': ['doctor', 'medico', 'médico', 'psicolog*', 'dentista', 'odontolog*', 'consulta', 'analisis', 'análisis', 'prepaga', 'obra social'],
      'Farmacia': ['farmacia', 'farmacity', 'remedio*', 'medicamento*'],
      'Educación': ['curso', 'facultad', 'colegio', 'libro*'],
    },
    'Entretenimiento': {
      'Vacaciones': ['vacaciones', 'hotel', 'pasaje*', 'airbnb', 'viaje'],
      'Streaming': ['netflix', 'spotify', 'hbo', 'max', 'disney', 'prime video', 'paramount', 'streaming', 'youtube premium'],
      'Salidas': ['bar', 'boliche', 'salida', 'previa', 'birra', 'cerveza*', 'recital', 'teatro', 'cine'],
      'Hobbies': ['hobby', 'hobbies'],
    },
    'Compras': {
      'Ropa': ['ropa', 'zapatilla*', 'remera*', 'pantalon*', 'pantalón', 'campera*', 'zapato*', 'buzo*', 'vestido*'],
      'Electrónica': ['auriculares', 'notebook', 'cargador', 'electronica', 'electrónica', 'tablet'],
      'Hogar': ['muebles', 'sabanas', 'sábanas', 'bazar', 'easy', 'sodimac', 'blanquer*'],
      'Mascotas': ['veterinari*', 'mascota*', 'alimento perro', 'alimento gato', 'balanceado'],
      'Otros': ['shopping', 'regalo*'],
    },
    'Obligaciones': {
      'Monotributo': ['monotributo'],
      'IIBB': ['iibb', 'ingresos brutos'],
      'Deudas': ['deuda*', 'prestamo', 'préstamo'],
    },
    'Tarjetas': {
      'Resumen': ['resumen'],
      'Intereses': ['intereses'],
    },
    'Negocio': {
      'IA': ['ia', 'ai', 'claude', 'chatgpt', 'chat gpt', 'openai', 'gemini', 'midjourney', 'perplexity', 'copilot'],
      'Aplicaciones': ['app', 'apps', 'aplicacion', 'aplicación', 'aplicaciones', 'canva', 'notion', 'capcut', 'google workspace', 'dominio', 'hosting', 'vercel', 'adobe', 'figma', 'zoom', 'meta verified'],
    },
  },
  ingreso: {
    'Trabajo': {
      'Sueldo': ['sueldo', 'aguinaldo'],
      'Consultoría': ['consultoria', 'consultoría', 'asesoria', 'asesoría'],
      'Proyectos': ['proyecto*'],
      'Clientes': ['honorario*', 'factura*', 'freelance', 'cliente*'],
    },
    'Inversiones': {
      'Rendimientos': ['rendimiento*'],
      'Dividendos': ['dividendo*'],
      'Cripto': ['cripto', 'bitcoin', 'usdt'],
    },
    'Otros': {
      'Ventas': ['venta*', 'vendi', 'vendí'],
      'Reembolsos': ['reembolso*', 'devolucion', 'devolución'],
      'Regalos': ['regalo*'],
    },
  },
  ahorro: {
    'Reserva': {
      'Fondo emergencia': ['fondo de emergencia', 'emergencia'],
      'Caja de ahorro': ['caja de ahorro'],
    },
    'Inversiones': {
      'Plazo fijo': ['plazo fijo'],
      'Acciones': ['accion*', 'acción', 'cedear*'],
      'Cripto': ['cripto', 'bitcoin', 'usdt'],
      'Fondos': ['fci', 'fondo comun', 'fondo común', 'money market'],
      'Bonos': ['bono*'],
    },
    'Dólares': {
      'Compra USD': ['dolar*', 'dólar*', 'usd'],
    },
  },
};

// Clasificador gratis por palabras clave (sin IA): interpreta frases tipo
// "gasté 8500 en el super" / "cobré 60000 de Falfer" / "ahorré 5000 en dólares".
function guessTransaction(raw, { categories = {}, clients = [], defaultCur = 'ARS' } = {}) {
  const text = (raw || '').toLowerCase();

  let type = 'gasto';
  if (/(^|[^a-záéíóúñ])(ahorr|apart[ée]|fondo de emergencia)/.test(text)) type = 'ahorro';
  else if (/(^|[^a-záéíóúñ])(cobr[ée]|cobramos|ingres[oó]|me pagaron|nos pagaron|deposit|entr[oó] plata|sueldo|honorario)/.test(text)) type = 'ingreso';

  // Montos: "8.500" = ocho mil quinientos (punto de miles), "15 mil" / "15k"
  const amounts = [];
  const numRe = /(\d[\d.,]*)\s*(mil\b|k\b|lucas?\b)?/g;
  let mm;
  while ((mm = numRe.exec(text))) {
    let raw0 = mm[1].replace(/[.,]$/, '');
    // Solo puntos agrupando de a 3 dígitos → separador de miles
    if (/^\d{1,3}(\.\d{3})+$/.test(raw0)) raw0 = raw0.replace(/\./g, '');
    let n = parseAmount(raw0);
    if (isNaN(n) || n <= 0) continue;
    if (mm[2]) n *= 1000;
    amounts.push(n);
  }
  const amt = amounts.length ? Math.max(...amounts) : 0;

  let pay;
  if (type === 'gasto') {
    if (/tarjeta|cr[eé]dito|cuotas/.test(text)) pay = 'credito';
    else if (/efectivo|cash/.test(text)) pay = 'efectivo';
    else pay = 'transferencia';
  }

  const cats = categories[type] || [];
  // Palabra completa (o que EMPIECE con la palabra clave si prefix): así "gasté"
  // no matchea "gas" ni "farmacia" matchea la subcategoría "IA"
  const L = 'a-záéíóúüñ0-9';
  const esc = (w) => w.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const hasWord = (w, prefix) =>
    !!w && new RegExp('(^|[^' + L + '])' + esc(w) + (prefix ? '' : '(?![' + L + '])')).test(text);
  const clientMatch = clients.find((c) => c && hasWord(c));
  if (type === 'ingreso' && clientMatch && cats.some((c) => c.n === 'Trabajo')) {
    return { type, cat: 'Trabajo', sub: 'Clientes', amt, cur: defaultCur, desc: clientMatch, pay };
  }

  let bestCat = null;
  let bestSub = '';
  for (const c of cats) {
    if (hasWord(c.n)) bestCat = c.n;
    for (const s of c.s || []) {
      if (s && s !== 'Otros' && hasWord(s)) {
        bestCat = c.n;
        bestSub = s;
      }
    }
  }
  // Palabras clave → categoría + subcategoría ("*" al final = alcanza con que
  // la palabra empiece así). Si ya se detectó la categoría por nombre, solo
  // se busca la subcategoría dentro de esa categoría.
  const hasKw = (w) => (w.endsWith('*') ? hasWord(w.slice(0, -1), true) : hasWord(w));
  if (!bestSub) {
    outer: for (const [catName, subs] of Object.entries(KEYWORD_SUBS[type] || {})) {
      if (bestCat && bestCat !== catName) continue;
      const catObj = cats.find((c) => c.n === catName);
      if (!catObj) continue;
      for (const [subName, words] of Object.entries(subs)) {
        if (words.some(hasKw)) {
          bestCat = catName;
          if ((catObj.s || []).includes(subName)) bestSub = subName;
          break outer;
        }
      }
    }
  }
  if (!bestCat && type === 'ahorro' && cats.some((c) => c.n === 'Reserva')) {
    bestCat = 'Reserva';
    bestSub = 'Caja de ahorro';
  }
  if (!bestCat) bestCat = cats[0]?.n || 'Otros';

  let desc = raw
    .replace(/^\s*(gast[eé]|pagu[eé]|compr[eé]|cobr[eé]|ahorr[eé]|ingres[oó])\s*/i, '')
    .replace(/\$?\s?[\d.,]+\s*(mil|k|lucas?)?\b/i, ' ')
    .replace(/\b(con|en)\s+(tarjeta|cr[eé]dito|efectivo|cuotas|transferencia)\b/gi, ' ')
    .replace(/\b(en|de|del|con|por|para)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!desc) desc = bestCat;

  return { type, cat: bestCat, sub: bestSub, amt, cur: defaultCur, desc, pay };
}

function parseDateStr(s) {
  if (!s) return null;
  const t = String(s).trim();
  let m;
  if ((m = t.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/)))
    return `${m[1]}-${pad2(m[2])}-${pad2(m[3])}`;
  if ((m = t.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})/))) {
    let y = m[3];
    if (y.length === 2) y = '20' + y;
    const day = +m[1], mon = +m[2];
    if (day > 31 || mon > 12) return null;
    return `${y}-${pad2(mon)}-${pad2(day)}`;
  }
  return null;
}

function parseCSV(text) {
  const clean = String(text).replace(/^﻿/, '');
  const lines = clean.split(/\r\n|\n|\r/).filter((l) => l.trim() !== '');
  if (lines.length < 2) return { headers: [], rows: [] };
  const head = lines[0];
  const delim =
    (head.split(';').length || 0) > (head.split(',').length || 0) ? ';' : ',';
  const parseLine = (line) => {
    const out = [];
    let cur = '', inQ = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (inQ) {
        if (ch === '"') {
          if (line[i + 1] === '"') { cur += '"'; i++; }
          else inQ = false;
        } else cur += ch;
      } else if (ch === '"') inQ = true;
      else if (ch === delim) { out.push(cur); cur = ''; }
      else cur += ch;
    }
    out.push(cur);
    return out.map((x) => x.trim());
  };
  const headers = parseLine(head).map((h) => h.toLowerCase().trim());
  const rows = lines.slice(1).map(parseLine);
  return { headers, rows };
}

function mapParsedRows(headers, rows) {
  if (!headers || !headers.length)
    throw new Error('El archivo está vacío o no tiene filas de datos.');
  const norm = headers.map((h) => String(h == null ? '' : h).toLowerCase().trim());
  const idx = {};
  for (const [field, aliases] of Object.entries(COL_ALIASES)) {
    // Coincidencia exacta primero; si el encabezado del excel no calza
    // justo (ej: "Rubro del gasto"), probamos si contiene algún alias.
    let i = norm.findIndex((h) => aliases.includes(h));
    if (i === -1) i = norm.findIndex((h) => aliases.some((a) => h.includes(a)));
    idx[field] = i;
  }
  if (idx.fecha === -1 || idx.monto === -1)
    throw new Error(
      'Faltan columnas obligatorias. Necesito al menos "fecha" y "monto" en los encabezados.'
    );
  const valid = [], invalid = [];
  rows.forEach((cols, i) => {
    const rowNum = i + 2;
    const get = (f) =>
      idx[f] >= 0 && cols[idx[f]] != null ? String(cols[idx[f]]).trim() : '';
    const amt = parseAmount(get('monto'));
    const date = parseDateStr(get('fecha'));
    if (!amt || amt <= 0) {
      invalid.push({ rowNum, reason: 'monto inválido o vacío' });
      return;
    }
    if (!date) {
      invalid.push({ rowNum, reason: 'fecha inválida (usá AAAA-MM-DD o DD/MM/AAAA)' });
      return;
    }
    const rawType = get('tipo').toLowerCase();
    const type = rawType.startsWith('ing')
      ? 'ingreso'
      : rawType.startsWith('aho')
      ? 'ahorro'
      : 'gasto';
    const rawCat = get('categoria');
    const cat =
      CAT_MAP[rawCat.toLowerCase()] ||
      rawCat ||
      (type === 'gasto' ? 'Compras' : 'Otros');
    const desc = [get('concepto'), get('descripcion')]
      .filter(Boolean)
      .join(' — ');
    const tx = {
      type,
      cat,
      sub: get('subcategoria'),
      amt,
      desc,
      date,
      cur: get('moneda').toUpperCase() === 'USD' ? 'USD' : 'ARS',
      recurring: false,
    };
    const who = get('member');
    if (who) tx.member = who;
    if (type === 'gasto') {
      const p = get('medio_pago').toLowerCase();
      tx.pay = p.includes('cred')
        ? 'credito'
        : p.includes('transf')
        ? 'transferencia'
        : p.includes('efe')
        ? 'efectivo'
        : 'debito';
    }
    valid.push(tx);
  });
  return { valid, invalid, fileCats: true };
}

function mapImportRows(text) {
  const { headers, rows } = parseCSV(text);
  return mapParsedRows(headers, rows);
}

/* ── PDF bank statement parsers ── */

async function extractPDFText(arrayBuffer) {
  const pdfjsLib = await import('pdfjs-dist');
  pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;
  const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
  let fullText = '';
  for (let p = 1; p <= pdf.numPages; p++) {
    const page = await pdf.getPage(p);
    const content = await page.getTextContent();
    const byY = new Map();
    for (const item of content.items) {
      if (!item.str.trim()) continue;
      const y = Math.round(item.transform[5]);
      if (!byY.has(y)) byY.set(y, []);
      byY.get(y).push({ x: item.transform[4], str: item.str });
    }
    const lines = [...byY.entries()]
      .sort((a, b) => b[0] - a[0])
      .map(([, items]) => items.sort((a, b) => a.x - b.x).map(i => i.str).join(' '));
    fullText += lines.join('\n') + '\n';
  }
  return fullText;
}

function detectBankPDF(text) {
  if (/banco\s*macro|\bMacro\b/i.test(text)) return 'macro';
  if (/supervielle/i.test(text)) return 'supervielle';
  if (/galicia/i.test(text)) return 'galicia';
  return null;
}

const _PDF_SKIP = /^(SU PAGO EN|DEV\.IMP\.|INTERESES\s+FINAN|IMP\s+DE\s+SELLOS|DB\s+IVA|IVA\s+RG|DB\.RG\s+\d|BONIF\.\s+CONSUMO|Tarjeta\s+\d)/i;
const _CUOTA_RE = /\s+[Cc]uota\s+(\d+)\/(\d+)/;

function guessCatPDF(desc) {
  const d = desc.toLowerCase();
  if (/netflix|spotify|disney|amazon\s*prime|apple\.com|youtube|playstation|hbo|deezer|flow/i.test(d)) return 'Entretenimiento';
  if (/pedidosya|rappi|glovo/i.test(d)) return 'Delivery';
  if (/\bcoto\b|carrefour|\bdia\b|walmart|\bvea\b|disco|jumbo|supermercado/i.test(d)) return 'Supermercado';
  if (/sushi|restaurant|nikkei|cantina|parrilla|cafeter/i.test(d)) return 'Restaurantes';
  if (/airline|lan\b|aerolin|flybondi|jetsmart|hotel|booking|airbnb/i.test(d)) return 'Viajes';
  if (/google|microsoft|adobe|dropbox|github/i.test(d)) return 'Tecnología';
  if (/farmacia|medic|clinica|salud/i.test(d)) return 'Salud';
  if (/\buber\b|cabify|remis/i.test(d)) return 'Transporte';
  return 'Compras';
}

function parseMacroPDF(text) {
  const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
  const startIdx = lines.findIndex(l => /SALDO ANTERIOR/.test(l));
  const endIdx = lines.findIndex((l, i) => i > startIdx && /SALDO ACTUAL/.test(l));
  if (startIdx === -1) return { valid: [], invalid: [{ rowNum: '—', reason: 'No se encontró la sección de movimientos' }] };
  const txLines = lines.slice(startIdx + 1, endIdx > -1 ? endIdx : undefined);
  const valid = [];
  const invalid = [];
  const dateRe = /^(\d{2})\.(\d{2})\.(\d{2})\s+(.*)/;
  for (const line of txLines) {
    const dm = line.match(dateRe);
    if (!dm) continue;
    const [, dd, mm, yy, rest] = dm;
    if (_PDF_SKIP.test(rest)) continue;
    const date = `20${yy}-${mm}-${dd}`;
    const isUSD = /\bUSD\b/i.test(rest);
    const allAmts = [...rest.matchAll(/([\d.]+,\d{2})(-?)/g)];
    if (!allAmts.length) { invalid.push({ rowNum: line.slice(0, 20), reason: 'sin monto' }); continue; }
    const lastAmt = allAmts[allAmts.length - 1];
    if (lastAmt[2] === '-') continue;
    const amt = parseAmount(lastAmt[1]);
    if (!amt || amt <= 0) continue;
    const cuotaMatch = rest.match(_CUOTA_RE);
    let desc = rest
      .replace(/^[A-Z0-9]+[K*]?\s+/, '')
      .replace(_CUOTA_RE, '')
      .replace(/\s*\bUSD\b\s*/gi, ' ')
      .replace(/\s+[\d.]+,\d{2}-?\s*$/g, '')
      .replace(/\s+[\d.]+,\d{2}-?\s*$/g, '')
      .trim();
    if (cuotaMatch) desc += ` (cuota ${cuotaMatch[1]}/${cuotaMatch[2]})`;
    valid.push({ type: 'gasto', cat: guessCatPDF(desc), sub: '', amt, desc, date, cur: isUSD ? 'USD' : 'ARS', recurring: false, pay: 'credito', imported: true });
  }
  return { valid, invalid };
}

async function parseBankPDF(arrayBuffer) {
  const text = await extractPDFText(arrayBuffer);
  const bank = detectBankPDF(text);
  if (!bank) throw new Error('No reconocí el banco. Por ahora soportamos Macro, Supervielle y Galicia.');
  if (bank === 'macro') return parseMacroPDF(text);
  throw new Error(`Soporte para ${bank} próximamente.`);
}

/* ── Palette ── */
const P_LIGHT = {
  bg: '#F5F4EF',
  cd: '#FFFFFF',
  c2: '#EFEFEA',
  bd: '#E0DDD5',
  tx: '#1A1A18',
  sb: '#7A7A72',
  ac: '#014641',
  al: '#3A7BD5',
  ab: '#E4EDEC',
  gn: '#1A7A5E',
  gb: '#E6F5F0',
  rd: '#C0392B',
  rb: '#FDECEA',
  am: '#B58A1B',
  amb: 'rgba(181,138,27,0.09)',
  pu: '#8B5CF6',
  pb: 'rgba(139,92,246,0.09)',
  bal: '#014641',
  ar: '#C9B89A',
};
const P_DARK = {
  bg: '#111C1B',
  cd: '#1A2826',
  c2: '#213330',
  bd: '#1F3330',
  tx: '#F0EFEA',
  sb: '#8AA8A6',
  ac: '#02685F',
  al: '#3A7BD5',
  ab: '#012E2B',
  gn: '#2EC4A0',
  gb: '#0A2E25',
  rd: '#E8715E',
  rb: '#2E1410',
  am: '#C9A030',
  amb: 'rgba(201,160,48,0.12)',
  pu: '#9B8EC0',
  pb: 'rgba(155,142,192,0.12)',
  bal: '#013D38',
  ar: '#8A7A65',
};
// Lee el tema guardado localmente para aplicarlo ya mismo (login, splash),
// sin esperar a que Firestore devuelva settings.theme.
const savedTheme = (() => {
  try {
    return localStorage.getItem('aureo-theme');
  } catch {
    return null;
  }
})();
let P = { ...(savedTheme === 'dark' ? P_DARK : P_LIGHT) };
if (typeof document !== 'undefined') {
  document.body.style.background = P.bg;
}
const pal = [
  '#E07840',
  '#3A7BD5',
  '#1A7A5E',
  '#8B5CF6',
  '#D4678A',
  '#014641',
  '#C9B89A',
];

/* ── Shared UI ── */
function Box({ children, style }) {
  return (
    <div
      style={{
        background: P.cd,
        border: `1px solid ${P.bd}`,
        borderRadius: 22,
        padding: 18,
        boxShadow: '0 1px 4px rgba(42,38,33,0.05)',
        ...style,
      }}
    >
      {children}
    </div>
  );
}

// ── Toasts (reemplazan a alert) ──
function notify(message, type = 'info') {
  window.dispatchEvent(
    new CustomEvent('app-toast', { detail: { message, type } })
  );
}
function Toaster() {
  const [toasts, setToasts] = useState([]);
  const counter = useRef(0);
  useEffect(() => {
    const handler = (e) => {
      const id = ++counter.current;
      setToasts((ts) => [...ts, { id, ...e.detail }]);
      setTimeout(
        () => setToasts((ts) => ts.filter((t) => t.id !== id)),
        3500
      );
    };
    window.addEventListener('app-toast', handler);
    return () => window.removeEventListener('app-toast', handler);
  }, []);
  if (!toasts.length) return null;
  return (
    <div
      style={{
        position: 'fixed',
        bottom: 84,
        left: 0,
        right: 0,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        gap: 8,
        zIndex: 500,
        pointerEvents: 'none',
        padding: '0 16px',
      }}
    >
      {toasts.map((t) => (
        <div
          key={t.id}
          style={{
            background:
              t.type === 'error'
                ? P.rd
                : t.type === 'success'
                ? P.gn
                : P.tx,
            color: '#fff',
            padding: '11px 18px',
            borderRadius: 12,
            fontSize: 13,
            fontWeight: 600,
            boxShadow: '0 8px 24px rgba(0,0,0,0.18)',
            maxWidth: 420,
            textAlign: 'center',
          }}
        >
          {t.message}
        </div>
      ))}
    </div>
  );
}
function Lbl({ children }) {
  return (
    <div
      style={{
        fontSize: 10,
        color: P.sb,
        fontWeight: 500,
        textTransform: 'uppercase',
        letterSpacing: 0.7,
        marginBottom: 5,
      }}
    >
      {children}
    </div>
  );
}
function Switch({ on, onClick, color }) {
  const c = color || P.ac;
  return (
    <button
      type="button"
      onClick={onClick}
      style={{
        width: 46,
        height: 27,
        borderRadius: 27,
        border: 'none',
        background: on ? c : P.bd,
        position: 'relative',
        cursor: 'pointer',
        padding: 0,
        flexShrink: 0,
        transition: 'background .18s',
      }}
    >
      <span
        style={{
          position: 'absolute',
          top: 3,
          left: on ? 22 : 3,
          width: 21,
          height: 21,
          borderRadius: '50%',
          background: '#fff',
          boxShadow: '0 1px 3px rgba(0,0,0,.3)',
          transition: 'left .18s',
        }}
      />
    </button>
  );
}
function Bar({ pct, color, h }) {
  return (
    <div style={{ height: h || 5, borderRadius: h || 5, background: P.c2 }}>
      <div
        style={{
          height: '100%',
          borderRadius: h || 5,
          background: color,
          width: `${Math.min(100, Math.max(0, pct))}%`,
          transition: 'width 0.4s',
        }}
      />
    </div>
  );
}

// Paleta para gráficos de categorías
const CHART_COLORS = [
  '#E15B4C', '#3A7BD5', '#1F9D57', '#E0A22E', '#7A5AF0',
  '#1FA6A0', '#D6608A', '#C98A2B', '#5B8DEF', '#9A8C6A',
];

// Dona SVG (segments: [{value, color}])
function Donut({ segments, size = 130, stroke = 16 }) {
  const total = segments.reduce((s, x) => s + x.value, 0) || 1;
  const r = size / 2 - stroke / 2 - 1;
  const c = 2 * Math.PI * r;
  const cx = size / 2;
  let offset = 0;
  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`}>
      <circle cx={cx} cy={cx} r={r} fill="none" stroke={P.c2} strokeWidth={stroke} />
      {segments.map((s, i) => {
        const len = (s.value / total) * c;
        const seg = (
          <circle
            key={i}
            cx={cx}
            cy={cx}
            r={r}
            fill="none"
            stroke={s.color}
            strokeWidth={stroke}
            strokeDasharray={`${len} ${c - len}`}
            strokeDashoffset={-offset}
            transform={`rotate(-90 ${cx} ${cx})`}
            strokeLinecap="butt"
          />
        );
        offset += len;
        return seg;
      })}
    </svg>
  );
}
function Nil({ t, icon, action, onAction, sub }) {
  return (
    <div
      style={{
        color: P.sb,
        fontSize: 13,
        textAlign: 'center',
        padding: '28px 16px',
      }}
    >
      {icon && <div style={{ fontSize: 30, marginBottom: 8 }}>{icon}</div>}
      <div style={{ fontWeight: 600, color: P.tx, fontSize: 14 }}>{t}</div>
      {sub && (
        <div style={{ marginTop: 4, fontSize: 12, color: P.sb }}>{sub}</div>
      )}
      {action && onAction && (
        <button
          onClick={onAction}
          style={{
            marginTop: 14,
            background: P.ac,
            color: '#fff',
            border: 'none',
            borderRadius: 12,
            padding: '10px 18px',
            fontSize: 13,
            fontWeight: 600,
            cursor: 'pointer',
          }}
        >
          {action}
        </button>
      )}
    </div>
  );
}
function NavB({ children, onClick }) {
  return (
    <button
      onClick={onClick}
      style={{
        background: P.cd,
        border: `1px solid ${P.bd}`,
        color: P.tx,
        width: 30,
        height: 30,
        borderRadius: 8,
        cursor: 'pointer',
        fontSize: 14,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
      }}
    >
      {children}
    </button>
  );
}

/* ══════════════════════════════════════════
   APP
   ══════════════════════════════════════════ */
export default function App() {
  const [user, setUser] = useState(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const unsub = onAuthStateChanged(auth, (u) => {
      setUser(u);
      setLoading(false);
    });
    return unsub;
  }, []);

  const login = async () => {
    try {
      await signInWithPopup(auth, googleProvider);
    } catch (e) {
      console.error('Login error:', e);
      notify('No pudimos iniciar sesión. Probá de nuevo.', 'error');
    }
  };

  const logout = async () => {
    await signOut(auth);
  };

  if (loading)
    return (
      <div
        style={{
          background: P.bg,
          minHeight: '100vh',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          fontFamily: "'Plus Jakarta Sans',sans-serif",
        }}
      >
        <link
          href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700;800&display=swap"
          rel="stylesheet"
        />
        <div style={{ textAlign: 'center' }}>
          <img
            src="/favicon.svg"
            alt="Aureo"
            style={{ width: 48, height: 48, marginBottom: 12 }}
          />
          <div style={{ color: P.sb, fontSize: 14 }}>Cargando...</div>
        </div>
      </div>
    );

  return (
    <>
      {!user ? (
        <LoginScreen onLogin={login} />
      ) : (
        <MainApp user={user} onLogout={logout} />
      )}
      <Toaster />
    </>
  );
}

/* ══════════════════════════════════════════
   LOGIN
   ══════════════════════════════════════════ */
function LoginScreen({ onLogin }) {
  const mob = window.innerWidth < 680;
  return (
    <div
      style={{
        background: P.bg,
        minHeight: '100vh',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        fontFamily: "'Plus Jakarta Sans',sans-serif",
        padding: 20,
      }}
    >
      <link
        href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700;800&display=swap"
        rel="stylesheet"
      />
      <div
        style={{
          background: P.cd,
          borderRadius: 24,
          padding: mob ? '36px 24px' : '44px 36px',
          width: '100%',
          maxWidth: 380,
          boxShadow: '0 12px 40px rgba(42,38,33,0.1)',
          textAlign: 'center',
        }}
      >
        <img
          src="/favicon.svg"
          alt="Aureo"
          style={{ width: 56, height: 56, marginBottom: 16 }}
        />
        <p
          style={{
            fontSize: 14,
            color: P.sb,
            marginBottom: 32,
            lineHeight: 1.5,
          }}
        >
          Controlá tus finanzas personales y compartidas, simple y claro.
        </p>
        <button
          onClick={onLogin}
          style={{
            width: '100%',
            background: P.cd,
            border: `1px solid ${P.bd}`,
            color: P.tx,
            padding: '14px 20px',
            borderRadius: 14,
            fontSize: 15,
            fontWeight: 500,
            cursor: 'pointer',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 10,
            boxShadow: '0 2px 8px rgba(0,0,0,0.06)',
            transition: 'box-shadow 0.2s',
          }}
        >
          <svg width="20" height="20" viewBox="0 0 48 48">
            <path
              fill="#EA4335"
              d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
            />
            <path
              fill="#4285F4"
              d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
            />
            <path
              fill="#FBBC05"
              d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
            />
            <path
              fill="#34A853"
              d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
            />
          </svg>
          Continuar con Google
        </button>
        <p style={{ fontSize: 11, color: P.sb, marginTop: 20 }}>
          Tus datos se guardan en la nube. Accedé desde cualquier dispositivo.
        </p>
      </div>
    </div>
  );
}

/* ══════════════════════════════════════════
   MAIN APP (authenticated)
   ══════════════════════════════════════════ */
function MainApp({ user, onLogout }) {
  // ── State ──
  const [tx, setTx] = useState([]);
  const [goals, setGoals] = useState([]);
  const [settings, setSettings] = useState({
    budgets: {},
    savPct: 20,
    efund: { expenses: {}, saved: 0 },
  });
  const [myGroups, setMyGroups] = useState([]); // [{id, name, members}]
  const [groupTx, setGroupTx] = useState({}); // {groupId: [tx]}
  const [dataLoaded, setDataLoaded] = useState(false);
  const [settingsLoaded, setSettingsLoaded] = useState(false);

  const [tab, setTab] = useState('dashboard');
  const [pendingFilter, setPendingFilter] = useState(null);
  const [personFilter, setPersonFilter] = useState('');
  const goToFilter = (type, q, m, member) => {
    if (member) setPersonFilter(member);
    setPendingFilter({ type: type || 'todos', q: q || '', seq: Date.now() });
    if (m) setMonth(m);
    setTab('movs');
  };
  const [modal, setModal] = useState(null);
  const [editItem, setEditItem] = useState(null);
  const [month, setMonth] = useState(mk(new Date()));
  const [cur, setCur] = useState('ARS');

  const [showImport, setShowImport] = useState(false);
  // Movimientos leídos de una foto en el bot, para revisarlos en Importar
  const [importInit, setImportInit] = useState(null);
  const [showCats, setShowCats] = useState(false);
  const [showExchange, setShowExchange] = useState(false);
  const [viewScope, setViewScope] = useState('personal');
  const [mob, setMob] = useState(window.innerWidth < 680);
  const [joinCode, setJoinCode] = useState('');
  const [menuOpen, setMenuOpen] = useState(false);
  const [showCode, setShowCode] = useState(false);

  useEffect(() => {
    const h = () => setMob(window.innerWidth < 680);
    window.addEventListener('resize', h);
    return () => window.removeEventListener('resize', h);
  }, []);

  useEffect(() => {
    if (!menuOpen) return;
    const h = (e) => {
      if (e.key === 'Escape') setMenuOpen(false);
    };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, [menuOpen]);

  const menuRow = {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    width: '100%',
    textAlign: 'left',
    background: 'transparent',
    border: 'none',
    padding: '10px 12px',
    borderRadius: 10,
    cursor: 'pointer',
    fontSize: 14,
    color: P.tx,
    fontFamily: 'inherit',
  };
  const miniBtn = (active) => ({
    background: active ? P.ac + '18' : P.c2,
    border: `1px solid ${active ? P.ac : P.bd}`,
    color: active ? P.ac : P.sb,
    padding: '4px 10px',
    borderRadius: 8,
    cursor: 'pointer',
    fontSize: 11,
    fontWeight: 500,
    fontFamily: 'inherit',
  });

  // ── Load personal data from Firestore ──
  useEffect(() => {
    if (!user) return;
    const unsubs = [];

    // Settings
    unsubs.push(
      onSnapshot(doc(db, 'users', user.uid), (snap) => {
        if (snap.exists()) setSettings((s) => ({ ...s, ...snap.data() }));
        setSettingsLoaded(true);
      })
    );

    // Transactions
    unsubs.push(
      onSnapshot(collection(db, 'users', user.uid, 'transactions'), (snap) => {
        setTx(snap.docs.map((d) => ({ id: d.id, ...d.data() })));
      })
    );

    // Goals
    unsubs.push(
      onSnapshot(collection(db, 'users', user.uid, 'goals'), (snap) => {
        setGoals(snap.docs.map((d) => ({ id: d.id, ...d.data() })));
      })
    );

    // Groups where I'm a member
    unsubs.push(
      onSnapshot(
        query(
          collection(db, 'groups'),
          where('memberIds', 'array-contains', user.uid)
        ),
        (snap) => {
          const grps = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
          setMyGroups(grps);
          // Listen to each group's transactions
          grps.forEach((g) => {
            unsubs.push(
              onSnapshot(
                collection(db, 'groups', g.id, 'transactions'),
                (snap) => {
                  setGroupTx((prev) => ({
                    ...prev,
                    [g.id]: snap.docs.map((d) => ({ id: d.id, ...d.data() })),
                  }));
                }
              )
            );
          });
        }
      )
    );

    setDataLoaded(true);
    return () => unsubs.forEach((u) => u());
  }, [user]);

  // ── Save settings to Firestore ──
  const saveSettings = useCallback(
    async (newSettings) => {
      const merged = { ...settings, ...newSettings };
      setSettings(merged);
      await setDoc(
        doc(db, 'users', user.uid),
        {
          budgets: merged.budgets,
          savPct: merged.savPct,
          defScope: merged.defScope,
          efund: merged.efund,
          customCats: merged.customCats || {},
          favorites: merged.favorites || [],
          savings: merged.savings || [],
          cards: merged.cards || [],
          clients: merged.clients || [],
          theme: merged.theme || 'light',
          name: user.displayName,
          email: user.email,
        },
        { merge: true }
      );
    },
    [user, settings]
  );

  // ── Transaction CRUD ──
  const addTx = async (t) => {
    try {
      if (t.scope === 'grupo' && t.groupId) {
        await addDoc(collection(db, 'groups', t.groupId, 'transactions'), {
          ...t,
          createdBy: user.uid,
          createdByName: user.displayName,
          createdAt: new Date().toISOString(),
        });
      } else {
        await addDoc(collection(db, 'users', user.uid, 'transactions'), {
          ...t,
          createdAt: new Date().toISOString(),
        });
      }
      setModal(null);
      notify('Movimiento guardado', 'success');
    } catch (e) {
      console.error('addTx error:', e);
      notify('No pudimos guardar el movimiento. Probá de nuevo.', 'error');
    }
  };

  // Ref correcta según dónde vive la tx (grupo o personal)
  const txRefFor = (t) =>
    t.groupId
      ? doc(db, 'groups', t.groupId, 'transactions', t.id)
      : doc(db, 'users', user.uid, 'transactions', t.id);

  // Registrar la instancia de un pago recurrente en el mes visto.
  // Si ya existe una instancia de este mes (quedó pendiente al destildar),
  // solo la reactivamos en vez de crear un duplicado.
  // mKey permite pagar un mes anterior que quedó impago (Vencimientos)
  const registerRecurring = async (template, mKey = month) => {
    const existing = activeTx.find(
      (t) => t.serieId === template.serieId && mk(t.date) === mKey
    );
    if (existing) {
      try {
        await updateDoc(txRefFor(existing), { pending: false });
      } catch (e) {
        console.error('registerRecurring (update) error:', e);
        notify('No pudimos registrar el pago. Probá de nuevo.', 'error');
      }
      return;
    }
    const day = String(template.date || '').slice(8, 10) || '01';
    const newDate = `${mKey}-${day}`;
    const { id, createdAt, imported, skipMonths, ...rest } = template;
    await addTx({ ...rest, date: newDate, pending: false });
  };

  // Marcar un mes de un servicio como "no correspondía pagarlo" para que no
  // figure como impago (se guarda en la última instancia de la serie)
  const skipServiceMonth = async (template, mKey) => {
    try {
      await updateDoc(txRefFor(template), { skipMonths: arrayUnion(mKey) });
    } catch (e) {
      console.error('skipServiceMonth error:', e);
      notify('No pudimos guardar el cambio. Probá de nuevo.', 'error');
    }
  };

  // Quitar una serie recurrente: pone recurring=false en todas las txs de esa serieId
  const removeRecurringSerie = async (serieId) => {
    if (!serieId) return;
    const txsWithSerie = activeTx.filter((t) => t.serieId === serieId);
    if (txsWithSerie.length === 0) return;
    try {
      const batch = writeBatch(db);
      for (const t of txsWithSerie) batch.update(txRefFor(t), { recurring: false });
      await batch.commit();
      notify('Recurrente eliminado', 'success');
    } catch (e) {
      console.error('removeRecurringSerie error:', e);
      notify('No pudimos eliminar el recurrente. Probá de nuevo.', 'error');
    }
  };

  // Pausar / activar una serie recurrente sin eliminarla
  const pauseRecurringSerie = async (serieId, pause) => {
    if (!serieId) return;
    const txsWithSerie = activeTx.filter((t) => t.serieId === serieId);
    if (txsWithSerie.length === 0) return;
    try {
      const batch = writeBatch(db);
      for (const t of txsWithSerie) batch.update(txRefFor(t), { paused: pause });
      await batch.commit();
      notify(pause ? 'Recurrente pausado ⏸️' : 'Recurrente activado ▶️', 'success');
    } catch (e) {
      console.error('pauseRecurringSerie error:', e);
      notify('No pudimos pausar el recurrente. Probá de nuevo.', 'error');
    }
  };

  // Destildar: marca como pendiente la instancia de esta serie en el mes
  // visto (no borra el documento, para no perder la definición del
  // recurrente si es la única instancia que existe).
  const unregisterRecurring = async (template) => {
    if (!template?.serieId) return;
    const insts = activeTx.filter((t) => t.serieId === template.serieId && mk(t.date) === month);
    if (insts.length === 0) return;
    try {
      const batch = writeBatch(db);
      for (const t of insts) batch.update(txRefFor(t), { pending: true });
      await batch.commit();
      notify('Quitamos el pago de este mes', 'success');
    } catch (e) {
      console.error('unregisterRecurring error:', e);
      notify('No pudimos quitar el pago. Probá de nuevo.', 'error');
    }
  };

  // "Era del mes pasado": el pago tildado en el mes que se está viendo en
  // realidad corresponde al mes anterior. Si ese mes no tenía pago, se le
  // cambia la fecha a ese mes; si ya estaba pagado, solo se destilda este.
  const moveRecurringToPrev = async (template, mKey = month) => {
    if (!template?.serieId) return;
    const insts = activeTx.filter((t) => t.serieId === template.serieId && mk(t.date) === mKey && !t.pending);
    if (!insts.length) return;
    const prevK = prevMk(mKey);
    const prevPaid = activeTx.some((t) => t.serieId === template.serieId && mk(t.date) === prevK && !t.pending);
    const [py, pm] = prevK.split('-').map(Number);
    const lastDay = new Date(py, pm, 0).getDate();
    try {
      const batch = writeBatch(db);
      insts.forEach((t, i) => {
        if (i === 0 && !prevPaid) {
          const day = Math.min(Number(String(t.date).slice(8, 10)) || 1, lastDay);
          batch.update(txRefFor(t), { date: `${prevK}-${String(day).padStart(2, '0')}`, pending: false });
        } else {
          batch.update(txRefFor(t), { pending: true });
        }
      });
      await batch.commit();
      notify(
        prevPaid
          ? `${MOF[pm - 1]} ya estaba pagado: quitamos el pago de este mes`
          : `Listo: el pago quedó en ${MOF[pm - 1]} y este mes queda pendiente`,
        'success'
      );
    } catch (e) {
      console.error('moveRecurringToPrev error:', e);
      notify('No pudimos mover el pago. Probá de nuevo.', 'error');
    }
  };

  // Ubicaciones posibles del documento, ordenadas por probabilidad.
  // Tolera datos viejos inconsistentes (scope/groupId pegados).
  const txRefs = (t) => {
    const personalRef = doc(db, 'users', user.uid, 'transactions', t.id);
    const groupRef = t.groupId
      ? doc(db, 'groups', t.groupId, 'transactions', t.id)
      : null;
    const order =
      t.scope === 'grupo' && groupRef
        ? [groupRef, personalRef]
        : [personalRef, groupRef];
    return order.filter(Boolean);
  };

  // Marcar un gasto programado como pagado (pasa a contar en el presupuesto)
  const markPaid = async (t) => {
    for (const ref of txRefs(t)) {
      try {
        await updateDoc(ref, { pending: false });
        notify('Pago registrado ✓', 'success');
        return;
      } catch (e) {
        if (e?.code !== 'not-found') {
          console.error('markPaid error:', e);
          notify('No pudimos registrar el pago. Probá de nuevo.', 'error');
          return;
        }
      }
    }
  };

  const updateTxFn = async (t) => {
    // ¿Cambió de espacio? (personal <-> grupo, o grupo A <-> grupo B)
    const orig = editItem || {};
    const origGroup = orig.scope === 'grupo' ? orig.groupId || null : null;
    const newGroup = t.scope === 'grupo' ? t.groupId || null : null;
    if (origGroup !== newGroup) {
      // Mudar entre colecciones: crear en el nuevo lugar y SOLO si funcionó, borrar el viejo
      try {
        const oldRef = origGroup
          ? doc(db, 'groups', origGroup, 'transactions', orig.id)
          : doc(db, 'users', user.uid, 'transactions', orig.id);
        const { id, createdAt, imported, ...rest } = t;
        const isGroup = rest.scope === 'grupo' && rest.groupId;
        const col = isGroup
          ? collection(db, 'groups', rest.groupId, 'transactions')
          : collection(db, 'users', user.uid, 'transactions');
        const extra = isGroup
          ? {
              createdBy: user.uid,
              createdByName: user.displayName,
              createdAt: new Date().toISOString(),
            }
          : { createdAt: new Date().toISOString() };
        await addDoc(col, { ...rest, ...extra });
        await deleteDoc(oldRef);
        setModal(null);
        setEditItem(null);
        notify('Movimiento movido', 'success');
        return;
      } catch (e) {
        console.error('moveTx error:', e);
        notify('No pudimos mover el movimiento. Probá de nuevo.', 'error');
        return;
      }
    }
    let lastErr;
    for (const ref of txRefs(t)) {
      try {
        await updateDoc(ref, t);
        setModal(null);
        setEditItem(null);
        notify('Cambios guardados', 'success');
        return;
      } catch (e) {
        lastErr = e;
        if (e?.code !== 'not-found') break;
      }
    }
    console.error('updateTx error:', lastErr, t);
    notify('No pudimos actualizar el movimiento. Probá de nuevo.', 'error');
  };

  const delTxFn = async (t) => {
    let lastErr;
    for (const ref of txRefs(t)) {
      try {
        await deleteDoc(ref);
        setModal(null);
        setEditItem(null);
        notify('Movimiento borrado', 'success');
        return;
      } catch (e) {
        lastErr = e;
        if (e?.code !== 'not-found') break;
      }
    }
    console.error('delTx error:', lastErr);
    notify('No pudimos borrar el movimiento. Probá de nuevo.', 'error');
  };

  // ── Bulk import → a Personal o a un Grupo ──
  const importTx = async (rows, dest) => {
    const isGroup = dest && dest !== 'personal';
    const col = isGroup
      ? collection(db, 'groups', dest, 'transactions')
      : collection(db, 'users', user.uid, 'transactions');
    const extra = isGroup
      ? {
          scope: 'grupo',
          groupId: dest,
          createdBy: user.uid,
          createdByName: user.displayName || user.email,
        }
      : { scope: 'personal' };
    // Deduplicate: skip rows that match an existing tx by date+monto+type
    // (las filas que el usuario confirmó como "es otro" vienen con dupOk)
    const existingKeys = new Set(
      (isGroup ? groupTx[dest] || [] : tx).map((t) => `${t.date}|${t.amt}|${t.type}`)
    );
    const fresh = rows
      .filter((r) => r.dupOk || !existingKeys.has(`${r.date}|${r.amt}|${r.type}`))
      .map(({ dupOk, ...r }) => r);
    const skipped = rows.length - fresh.length;
    const stamp = new Date().toISOString();
    let batch = writeBatch(db);
    let n = 0;
    for (const t of fresh) {
      batch.set(doc(col), { ...t, ...extra, imported: true, createdAt: stamp });
      n++;
      if (n % 450 === 0) {
        await batch.commit();
        batch = writeBatch(db);
      }
    }
    if (n % 450 !== 0) await batch.commit();
    return { imported: fresh.length, skipped };
  };

  // ── Exportar transacciones a CSV ──
  const exportCSV = (onlyMonth = false) => {
    const rows = onlyMonth
      ? activeTx.filter((t) => mk(t.date) === month)
      : activeTx;
    if (!rows.length) { notify('No hay movimientos para exportar.', 'info'); return; }
    const sorted = [...rows].sort((a, b) => String(b.date).localeCompare(String(a.date)));
    const headers = ['fecha','concepto','categoria','subcategoria','tipo','monto','moneda','medio_pago','quien_pago'];
    const lines = [headers.join(',')];
    sorted.forEach((t) => {
      const tipo = t.type === 'ingreso' ? 'Ingreso' : t.type === 'ahorro' ? 'Ahorro' : 'Egreso';
      const cols = [
        t.date,
        `"${(t.desc || t.sub || t.cat || '').replace(/"/g, '""')}"`,
        `"${(t.cat || '').replace(/"/g, '""')}"`,
        `"${(t.sub || '').replace(/"/g, '""')}"`,
        tipo,
        t.amt,
        t.cur || 'ARS',
        t.pay || '',
        `"${(t.member || t.createdByName || '').replace(/"/g, '""')}"`,
      ];
      lines.push(cols.join(','));
    });
    const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = onlyMonth ? `miplata_${month}.csv` : `miplata_todo.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  // ── Borrar todos los importados (personal) ──
  const clearImported = async () => {
    const items = tx.filter((t) => t.imported && t.scope !== 'grupo');
    if (!items.length) {
      notify('No hay movimientos importados para borrar.', 'info');
      return;
    }
    if (!window.confirm(`¿Borrar ${items.length} movimiento(s) importados? Esta acción NO se puede deshacer.`))
      return;
    try {
      let batch = writeBatch(db);
      let n = 0;
      for (const t of items) {
        batch.delete(doc(db, 'users', user.uid, 'transactions', t.id));
        n++;
        if (n % 450 === 0) { await batch.commit(); batch = writeBatch(db); }
      }
      if (n % 450 !== 0) await batch.commit();
      notify(`${items.length} importados borrados.`, 'success');
    } catch (e) {
      notify('Error al borrar: ' + (e?.message || e), 'error');
    }
  };

  // ── Vaciar mes: borra todos los movimientos del mes + espacio activos ──
  const clearMonth = async () => {
    const items = activeTx.filter((t) => mk(t.date) === month);
    const scopeName =
      viewScope === 'personal'
        ? 'Personal'
        : myGroups.find((g) => g.id === viewScope)?.name || 'Grupo';
    if (!items.length) {
      notify(`No hay movimientos en ${MOF[mi - 1]} ${yi} (${scopeName}).`, 'info');
      return;
    }
    if (
      !window.confirm(
        `¿Borrar ${items.length} movimiento(s) de ${MOF[mi - 1]} ${yi} en "${scopeName}"?\n\nEsta acción NO se puede deshacer.`
      )
    )
      return;
    try {
      let batch = writeBatch(db);
      let n = 0;
      for (const t of items) {
        const ref =
          viewScope === 'personal'
            ? doc(db, 'users', user.uid, 'transactions', t.id)
            : doc(db, 'groups', viewScope, 'transactions', t.id);
        batch.delete(ref);
        n++;
        if (n % 450 === 0) {
          await batch.commit();
          batch = writeBatch(db);
        }
      }
      if (n % 450 !== 0) await batch.commit();
      notify(`Listo, borramos ${items.length} movimiento(s).`, 'success');
    } catch (e) {
      console.error('clearMonth error:', e);
      notify('No pudimos vaciar el mes. Probá de nuevo.', 'error');
    }
  };

  // ── Goals CRUD ──
  const addGoalFn = async (g) => {
    await addDoc(collection(db, 'users', user.uid, 'goals'), g);
  };
  const updateGoalFn = async (id, amt) => {
    const g = goals.find((x) => x.id === id);
    if (!g) return;
    await updateDoc(doc(db, 'users', user.uid, 'goals', id), {
      saved: Math.max(0, (g.saved || 0) + amt),
    });
    // Registra el aporte como movimiento de ahorro real, para que se
    // descuente del balance del mes (si no, los cálculos no cierran).
    if (amt > 0) {
      try {
        await addDoc(collection(db, 'users', user.uid, 'transactions'), {
          type: 'ahorro',
          cat: 'Reserva',
          sub: 'Meta',
          amt,
          cur: g.currency || cur,
          desc: `Meta: ${g.name}`,
          date: td(),
          scope: 'personal',
          createdAt: new Date().toISOString(),
        });
      } catch (e) {
        console.error('updateGoalFn (tx) error:', e);
      }
    }
  };
  const delGoalFn = async (id) => {
    await deleteDoc(doc(db, 'users', user.uid, 'goals', id));
  };

  // ── Groups ──
  const createGroup = async (name) => {
    const ref = await addDoc(collection(db, 'groups'), {
      name,
      memberIds: [user.uid],
      memberNames: [user.displayName || user.email],
      createdBy: user.uid,
    });
    setViewScope(ref.id);
    return ref.id;
  };

  const joinGroup = async (groupId) => {
    try {
      const ref = doc(db, 'groups', groupId.trim());
      const snap = await getDoc(ref);
      if (!snap.exists()) {
        notify('No encontramos ese grupo. Revisá el código.', 'error');
        return;
      }
      await updateDoc(ref, {
        memberIds: arrayUnion(user.uid),
        memberNames: arrayUnion(user.displayName || user.email),
      });
      notify(`Te uniste al grupo "${snap.data().name}".`, 'success');
    } catch {
      notify('No pudimos unirte al grupo. Probá de nuevo.', 'error');
    }
  };

  // ── Computed ──
  const allGroupTx = useMemo(() => {
    const all = [];
    Object.entries(groupTx).forEach(([gid, txs]) => {
      txs.forEach((t) => all.push({ ...t, groupId: gid }));
    });
    return all;
  }, [groupTx]);

  const activeTx = useMemo(() => {
    if (viewScope === 'personal') return tx;
    const grp = myGroups.find((g) => g.id === viewScope);
    if (grp)
      return (groupTx[grp.id] || []).map((t) => ({ ...t, groupId: grp.id }));
    return [];
  }, [viewScope, tx, myGroups, groupTx]);

  // Filtro por persona (solo espacios compartidos): se aplica en Movimientos y Metas
  useEffect(() => { setPersonFilter(''); }, [viewScope]);
  const groupMembers = useMemo(() => {
    if (viewScope === 'personal') return [];
    const g = myGroups.find((x) => x.id === viewScope);
    return Array.from(new Set([...(g?.memberNames || []), ...activeTx.map((t) => t.member || t.createdByName).filter(Boolean)]));
  }, [viewScope, myGroups, activeTx]);
  const personTx = useMemo(
    () => (personFilter ? activeTx.filter((t) => (t.member || t.createdByName || '') === personFilter) : activeTx),
    [activeTx, personFilter]
  );
  const personBar = groupMembers.length > 1 && (tab === 'movs' || tab === 'goals') && (
    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: mob ? 12 : 16 }}>
      {['', ...groupMembers].map((w) => (
        <button
          key={w || 'todos'}
          onClick={() => setPersonFilter(w)}
          style={{ background: personFilter === w ? P.ac : P.cd, color: personFilter === w ? '#fff' : P.sb, border: personFilter === w ? 'none' : `1px solid ${P.bd}`, borderRadius: 20, padding: '6px 14px', fontSize: 12, fontWeight: 600, cursor: 'pointer' }}
        >
          {w ? '👤 ' + w.split(' ')[0] : 'Todos'}
        </button>
      ))}
    </div>
  );

  // Categorías personalizadas: unión de las propias + las de todos los
  // grupos compartidos, para que lo que agrega un integrante lo vea el otro
  const mergedCustomCats = useMemo(() => {
    const mergeInto = (base, extra) => {
      Object.entries(extra || {}).forEach(([type, list]) => {
        if (!base[type]) base[type] = [];
        (list || []).forEach((cc) => {
          if (!cc || !cc.n) return;
          const ex = base[type].find((c) => c.n === cc.n);
          if (ex) {
            (cc.s || []).forEach((sub) => {
              if (sub && !(ex.s || []).includes(sub)) ex.s = [...(ex.s || []), sub];
            });
          } else {
            base[type].push({ ...cc, s: [...(cc.s || [])] });
          }
        });
      });
      return base;
    };
    let m = JSON.parse(JSON.stringify(settings.customCats || {}));
    myGroups.forEach((g) => { m = mergeInto(m, g.customCats); });
    return m;
  }, [settings.customCats, myGroups]);
  // Guarda las categorías nuevas en el espacio que se está viendo (personal
  // o el grupo compartido), para que el resto del grupo también las vea
  // Se guardan SIEMPRE en el usuario y en todos sus grupos (cree quien las
  // cree y desde el espacio que sea), así las ven todas las personas del grupo.
  // updateDoc de un solo campo, para no pisar nada más.
  const saveCustomCats = async (cc) => {
    setSettings((s) => ({ ...s, customCats: cc }));
    try {
      await Promise.all([
        updateDoc(doc(db, 'users', user.uid), { customCats: cc }),
        ...myGroups.map((g) => updateDoc(doc(db, 'groups', g.id), { customCats: cc })),
      ]);
    } catch (e) {
      console.error('saveCustomCats error:', e);
      notify('No pudimos guardar las categorías.', 'error');
    }
  };
  // Una vez por sesión: si alguien tenía categorías creadas solo en su cuenta
  // personal, sumarlas a los grupos (unión; solo escribe si falta algo).
  const catsSynced = useRef(false);
  useEffect(() => {
    if (catsSynced.current || !settingsLoaded || !user || !myGroups.length) return;
    catsSynced.current = true;
    const own = settings.customCats || {};
    myGroups.forEach((g) => {
      const gc = JSON.parse(JSON.stringify(g.customCats || {}));
      let changed = false;
      Object.entries(own).forEach(([type, list]) => {
        if (!gc[type]) gc[type] = [];
        (list || []).forEach((cc) => {
          if (!cc || !cc.n) return;
          const ex = gc[type].find((c) => c.n === cc.n);
          if (!ex) {
            gc[type].push({ ...cc, s: [...(cc.s || [])] });
            changed = true;
          } else {
            (cc.s || []).forEach((sub) => {
              if (sub && !(ex.s || []).includes(sub)) {
                ex.s = [...(ex.s || []), sub];
                changed = true;
              }
            });
          }
        });
      });
      if (changed) {
        updateDoc(doc(db, 'groups', g.id), { customCats: gc }).catch((e) =>
          console.error('sync customCats grupo error:', e)
        );
      }
    });
  }, [settingsLoaded, user, myGroups, settings.customCats]);

  // Viajes (Metas > Viajes): viven en el doc del grupo o del usuario, campo "trips".
  // Se guardan con updateDoc de ese único campo para no pisar el resto.
  const tripsByScope = useMemo(() => {
    const m = { personal: settings.trips || [] };
    myGroups.forEach((g) => (m[g.id] = g.trips || []));
    return m;
  }, [settings.trips, myGroups]);
  // Inversiones (Metas > Mis inversiones): mismo esquema que los viajes, campo "investments"
  const investmentsByScope = useMemo(() => {
    const m = { personal: settings.investments || [] };
    myGroups.forEach((g) => (m[g.id] = g.investments || []));
    return m;
  }, [settings.investments, myGroups]);
  const saveInvestments = async (investments) => {
    try {
      if (viewScope !== 'personal') {
        await updateDoc(doc(db, 'groups', viewScope), { investments });
      } else {
        setSettings((s) => ({ ...s, investments }));
        await updateDoc(doc(db, 'users', user.uid), { investments });
      }
    } catch (e) {
      console.error('saveInvestments error:', e);
      notify('No pudimos guardar la inversión. Probá de nuevo.', 'error');
    }
  };
  const saveTrips = async (trips) => {
    try {
      if (viewScope !== 'personal') {
        await updateDoc(doc(db, 'groups', viewScope), { trips });
      } else {
        setSettings((s) => ({ ...s, trips }));
        await updateDoc(doc(db, 'users', user.uid), { trips });
      }
    } catch (e) {
      console.error('saveTrips error:', e);
      notify('No pudimos guardar el viaje. Probá de nuevo.', 'error');
    }
  };

  // Clientes (Ingreso > Trabajo > Clientes): unión de los propios + los de
  // todos los grupos compartidos, igual que las categorías personalizadas
  const mergedClients = useMemo(() => {
    const set = new Set(settings.clients || []);
    myGroups.forEach((g) => (g.clients || []).forEach((c) => set.add(c)));
    return [...set];
  }, [settings.clients, myGroups]);
  // Agrega una subcategoría a una categoría (base o personalizada) y la guarda
  // en el espacio que se está viendo, para que la vea todo el grupo
  const addSubcategory = (type, catName, sub) => {
    // Partir de TODAS las categorías (propias + grupos) para no perder ninguna
    const cc = JSON.parse(JSON.stringify(mergedCustomCats));
    if (!cc[type]) cc[type] = [];
    let entry = cc[type].find((c) => c.n === catName);
    if (!entry) {
      const base = getCats(type, mergedCustomCats).find((c) => c.n === catName);
      entry = { n: catName, i: base?.i || '🏷️', s: [] };
      cc[type].push(entry);
    }
    if (!(entry.s || []).includes(sub)) entry.s = [...(entry.s || []), sub];
    saveCustomCats(cc);
  };
  const saveClient = async (name) => {
    if (viewScope !== 'personal') {
      const grp = myGroups.find((g) => g.id === viewScope);
      try {
        await updateDoc(doc(db, 'groups', viewScope), {
          clients: [...new Set([...(grp?.clients || []), name])],
        });
      } catch (e) {
        console.error('saveClient (grupo) error:', e);
        notify('No pudimos guardar el cliente en el grupo.', 'error');
      }
    } else {
      saveSettings({ clients: [...new Set([...(settings.clients || []), name])] });
    }
  };
  // Precarga los clientes que Mica ya tenía, la primera vez que se usa esto.
  // OJO: escribe SOLO el campo "clients" con updateDoc (nunca setDoc con los
  // demás campos de settings), para no pisar cards/customCats/etc. si este
  // efecto llega a dispararse antes de que el resto de settings haya cargado.
  const seededClients = useRef(false);
  useEffect(() => {
    if (seededClients.current || !settingsLoaded || settings.clients) return;
    seededClients.current = true;
    updateDoc(doc(db, 'users', user.uid), {
      clients: ['Falfer', 'Nay', 'Nati', 'Jacqui', 'Asesoría Ads'],
    }).catch((e) => console.error('seed clients error:', e));
  }, [settingsLoaded, settings.clients, user]);

  // Aplicar tema antes de renderizar
  Object.assign(P, (settings.theme || 'light') === 'dark' ? P_DARK : P_LIGHT);
  useEffect(() => {
    document.body.style.background = P.bg;
    try {
      localStorage.setItem('aureo-theme', settings.theme === 'dark' ? 'dark' : 'light');
    } catch {}
  }, [settings.theme]);

  const mtx = chargesForMonth(activeTx, month, settings.cards, true).filter((t) => t.cur === cur);
  // Los gastos PROGRAMADOS (pendientes de pago) no cuentan hasta marcarse pagados
  const paid = (t) => !t.pending;
  const totIn = mtx
    .filter((t) => t.type === 'ingreso' && paid(t))
    .reduce((s, t) => s + t.amt, 0);
  const totOut = mtx
    // Los gastos pagados con ahorros no bajan el balance: esa plata ya se apartó
    .filter((t) => t.type === 'gasto' && !t.fromSav && paid(t))
    .reduce((s, t) => s + t.amt, 0);
  const totSav = mtx
    .filter((t) => t.type === 'ahorro' && paid(t))
    .reduce((s, t) => s + t.amt, 0);
  const bal = totIn - totOut - totSav;
  const byCat = useMemo(() => {
    const m = {};
    mtx
      .filter((t) => t.type === 'gasto' && !t.pending && !isTripTx(t))
      .forEach((t) => {
        m[t.cat] = (m[t.cat] || 0) + t.amt;
      });
    return Object.entries(m).sort((a, b) => b[1] - a[1]);
  }, [mtx]);
  // Gastos de viaje del mes, por viaje (apartado propio en el Dashboard)
  const tripMonth = useMemo(() => {
    const names = {};
    (tripsByScope[viewScope] || []).forEach((t) => (names[t.id] = t.name));
    const m = {};
    mtx
      .filter((t) => t.type === 'gasto' && !t.pending && isTripTx(t))
      .forEach((t) => {
        const k = (t.trip && names[t.trip]) || 'Otros viajes';
        m[k] = (m[k] || 0) + t.amt;
      });
    return Object.entries(m).sort((a, b) => b[1] - a[1]);
  }, [mtx, tripsByScope, viewScope]);
  // Saldo arrastrado de meses anteriores (lo que sobró: ingresos - gastos - ahorros)
  const carry = useMemo(() => {
    if (!month) return 0;
    const keys = new Set(
      activeTx.map((t) => mk(t.date)).filter((k) => k && k < month)
    );
    let s = 0;
    keys.forEach((k) => {
      chargesForMonth(activeTx, k, settings.cards, true)
        .filter((t) => t.cur === cur && !t.pending)
        .forEach((t) => {
          if (t.type === 'ingreso') s += t.amt;
          else if ((t.type === 'gasto' && !t.fromSav) || t.type === 'ahorro') s -= t.amt;
        });
    });
    return Math.round(s);
  }, [activeTx, month, cur, settings.cards]);

  // Gastos programados pendientes de pago (cualquier mes, scope/moneda actual)
  const pendingTx = activeTx
    .filter((t) => t.pending && t.cur === cur)
    .sort((a, b) => (String(a.date) > String(b.date) ? 1 : -1));

  const prevM = () => {
    const [y, m] = month.split('-').map(Number);
    setMonth(
      m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`
    );
  };
  const nextM = () => {
    const [y, m] = month.split('-').map(Number);
    setMonth(
      m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`
    );
  };
  const [yi, mi] = month.split('-').map(Number);

  // Aplicar el espacio predeterminado al cargar (una sola vez)
  const defaultApplied = useRef(false);
  useEffect(() => {
    if (defaultApplied.current) return;
    const d = settings.defScope;
    if (!d) return;
    if (d === 'personal') {
      setViewScope('personal');
      defaultApplied.current = true;
    } else if (myGroups.some((g) => g.id === d)) {
      setViewScope(d);
      defaultApplied.current = true;
    }
  }, [settings.defScope, myGroups]);

  const openEdit = (t) => {
    setEditItem(t);
    setModal('edit');
  };
  const openAdd = (type, extra) => {
    setEditItem({ type, ...extra });
    setModal('add');
  };
  const [showQuickAdd, setShowQuickAdd] = useState(false);
  const [showBot, setShowBot] = useState(false);
  // Abrir el formulario PRE-CARGADO como nuevo (sin id, fecha hoy)
  const openPrefill = (data) => {
    if (!data) return;
    const { id, createdAt, imported, date, serieId, recurring, ...rest } = data;
    setEditItem({ ...rest });
    setModal('add');
  };
  const lastTx = useMemo(
    () =>
      [...activeTx].sort((a, b) =>
        String(b.date) !== String(a.date)
          ? String(b.date) > String(a.date)
            ? 1
            : -1
          : String(b.createdAt || '') > String(a.createdAt || '')
          ? 1
          : -1
      )[0],
    [activeTx]
  );
  const favorites = settings.favorites || [];
  const saveFavorite = (fav) =>
    saveSettings({ favorites: [...favorites, fav] });
  const removeFavorite = (idx) =>
    saveSettings({ favorites: favorites.filter((_, i) => i !== idx) });

  return (
    <div
      style={{
        background: P.bg,
        minHeight: '100vh',
        color: P.tx,
        fontFamily: "'Plus Jakarta Sans',system-ui,sans-serif",
        paddingBottom: 76,
      }}
    >
      <link
        href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700;800&display=swap"
        rel="stylesheet"
      />

      {/* Header */}
      <header
        style={{
          background: P.cd,
          borderBottom: `1px solid ${P.bd}`,
          padding: mob ? '10px 14px' : '10px 24px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          position: 'sticky',
          top: 0,
          zIndex: 90,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <img
            src={settings.theme === 'dark' ? '/isologo-neg.svg' : '/isologo.svg'}
            alt=""
            style={{ width: 28, height: 28 }}
          />
          <img
            src={settings.theme === 'dark' ? '/aureo-wordmark-neg.svg' : '/aureo-wordmark.svg'}
            alt="Aureo"
            style={{ height: 15 }}
          />
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          {user.photoURL && (
            <img
              src={user.photoURL}
              alt=""
              style={{
                width: 30,
                height: 30,
                borderRadius: '50%',
                cursor: 'pointer',
                border: `2px solid ${menuOpen ? P.ac : 'transparent'}`,
              }}
              onClick={() => setMenuOpen((o) => !o)}
              title="Mi cuenta"
            />
          )}
          {!user.photoURL && (
            <button
              onClick={() => setMenuOpen((o) => !o)}
              style={{
                width: 30,
                height: 30,
                borderRadius: '50%',
                background: P.ab,
                border: `2px solid ${menuOpen ? P.ac : P.bd}`,
                fontSize: 11,
                fontWeight: 700,
                color: P.ac,
                cursor: 'pointer',
              }}
              title="Mi cuenta"
            >
              {user.displayName?.[0] || 'U'}
            </button>
          )}
        </div>
      </header>

      {/* Menú de cuenta + espacios */}
      {menuOpen && (
        <>
          <div
            onClick={() => {
              setMenuOpen(false);
              setShowCode(false);
            }}
            style={{
              position: 'fixed',
              inset: 0,
              background: 'rgba(0,0,0,0.25)',
              zIndex: 100,
            }}
          />
          <div
            style={{
              position: 'fixed',
              top: 56,
              right: mob ? 10 : 24,
              left: mob ? 10 : 'auto',
              width: mob ? 'auto' : 320,
              maxHeight: 'calc(100vh - 72px)',
              overflowY: 'auto',
              background: P.cd,
              border: `1px solid ${P.bd}`,
              borderRadius: 16,
              boxShadow: '0 12px 40px rgba(0,0,0,0.18)',
              zIndex: 101,
              padding: 6,
            }}
          >
            {/* Cuenta */}
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 10,
                padding: '10px 12px',
              }}
            >
              {user.photoURL ? (
                <img
                  src={user.photoURL}
                  alt=""
                  style={{ width: 40, height: 40, borderRadius: '50%' }}
                />
              ) : (
                <div
                  style={{
                    width: 40,
                    height: 40,
                    borderRadius: '50%',
                    background: P.ab,
                    color: P.ac,
                    fontWeight: 700,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                  }}
                >
                  {user.displayName?.[0] || 'U'}
                </div>
              )}
              <div style={{ minWidth: 0 }}>
                <div
                  style={{
                    fontWeight: 600,
                    fontSize: 14,
                    color: P.tx,
                    whiteSpace: 'nowrap',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                  }}
                >
                  {user.displayName || 'Mi cuenta'}
                </div>
                <div
                  style={{
                    fontSize: 11,
                    color: P.sb,
                    whiteSpace: 'nowrap',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                  }}
                >
                  {user.email}
                </div>
              </div>
            </div>

            <div style={{ height: 1, background: P.bd, margin: '4px 8px' }} />

            <div
              style={{
                fontSize: 11,
                fontWeight: 600,
                color: P.sb,
                letterSpacing: 0.5,
                padding: '8px 12px 4px',
              }}
            >
              MIS ESPACIOS
            </div>

            {/* Personal */}
            <button
              onClick={() => {
                setViewScope('personal');
                setMenuOpen(false);
                setShowCode(false);
              }}
              style={{
                ...menuRow,
                background: viewScope === 'personal' ? P.ab : 'transparent',
              }}
            >
              <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                👤 Personal {settings.defScope === 'personal' && '⭐'}
              </span>
              {viewScope === 'personal' && (
                <span style={{ color: P.ac }}>✓</span>
              )}
            </button>

            {myGroups.map((g) => (
              <div key={g.id}>
                <button
                  onClick={() => {
                    setViewScope(g.id);
                    setMenuOpen(false);
                    setShowCode(false);
                  }}
                  style={{
                    ...menuRow,
                    background: viewScope === g.id ? P.pu + '14' : 'transparent',
                  }}
                >
                  <span
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 8,
                      minWidth: 0,
                    }}
                  >
                    <span
                      style={{
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      👥 {g.name}
                    </span>
                    {settings.defScope === g.id && '⭐'}
                  </span>
                  {viewScope === g.id && (
                    <span style={{ color: P.pu }}>✓</span>
                  )}
                </button>
                {viewScope === g.id && (
                  <div
                    style={{
                      display: 'flex',
                      flexWrap: 'wrap',
                      alignItems: 'center',
                      gap: 6,
                      padding: '2px 12px 8px 34px',
                    }}
                  >
                    <button
                      onClick={() => saveSettings({ defScope: g.id })}
                      style={miniBtn(settings.defScope === g.id)}
                    >
                      {settings.defScope === g.id
                        ? '⭐ Predeterminado'
                        : '☆ Predeterminar'}
                    </button>
                    <button
                      onClick={() => setShowCode((s) => !s)}
                      style={miniBtn(false)}
                    >
                      🔑 {showCode ? 'Ocultar código' : 'Ver código'}
                    </button>
                    {showCode && (
                      <code
                        onClick={() => {
                          navigator.clipboard?.writeText(g.id);
                          notify('Código copiado.', 'success');
                        }}
                        title="Tocá para copiar"
                        style={{
                          background: P.c2,
                          padding: '4px 8px',
                          borderRadius: 6,
                          fontSize: 11,
                          fontWeight: 600,
                          color: P.tx,
                          cursor: 'pointer',
                          wordBreak: 'break-all',
                        }}
                      >
                        {g.id} 📋
                      </code>
                    )}
                  </div>
                )}
              </div>
            ))}

            {/* Acciones de grupo */}
            <button
              onClick={async () => {
                const name = prompt('Nombre del grupo:');
                setMenuOpen(false);
                if (name?.trim()) await createGroup(name.trim());
              }}
              style={menuRow}
            >
              ➕ Crear grupo
            </button>
            <button
              onClick={() => {
                const c = prompt('Pegá el código del grupo para unirte:');
                setMenuOpen(false);
                if (c?.trim()) joinGroup(c.trim());
              }}
              style={menuRow}
            >
              🔑 Unirme con un código
            </button>

            <div style={{ height: 1, background: P.bd, margin: '4px 8px' }} />

            <button
              onClick={() => {
                setShowCats(true);
                setMenuOpen(false);
              }}
              style={menuRow}
            >
              🏷️ Categorías
            </button>

            <div style={{ height: 1, background: P.bd, margin: '4px 8px' }} />

            <button
              onClick={onLogout}
              style={{ ...menuRow, color: P.rd, fontWeight: 600 }}
            >
              🚪 Cerrar sesión
            </button>
          </div>
        </>
      )}

      {/* Content */}
      <main
        style={{
          maxWidth: 800,
          margin: '0 auto',
          padding: mob ? '12px 10px' : '20px 20px',
        }}
      >
        {tab === 'dashboard' && (
          <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', marginBottom: mob ? 14 : 18 }}>
            <div>
              <div style={{ fontSize: mob ? 20 : 23, fontWeight: 800, color: P.tx, letterSpacing: -0.3 }}>
                Hola, {(user.displayName || user.email || 'vos').split(' ')[0]} 👋
              </div>
              <div style={{ fontSize: 13, fontWeight: 500, color: P.sb, marginTop: 3 }}>Controlá tus finanzas</div>
            </div>
            <div style={{ display: 'flex', background: P.c2, borderRadius: 8, border: `1px solid ${P.bd}`, overflow: 'hidden', flexShrink: 0 }}>
              {['ARS', 'USD'].map((c) => (
                <button
                  key={c}
                  onClick={() => setCur(c)}
                  style={{
                    background: cur === c ? P.ac : 'transparent',
                    color: cur === c ? '#fff' : P.sb,
                    border: 'none',
                    padding: '4px 10px',
                    fontSize: 10,
                    fontWeight: 600,
                    cursor: 'pointer',
                  }}
                >
                  {c}
                </button>
              ))}
            </div>
          </div>
        )}
        {(tab === 'dashboard' || tab === 'movs' || tab === 'goals') && (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              marginBottom: mob ? 12 : 18,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <NavB onClick={prevM}>‹</NavB>
              <span style={{ fontWeight: 600, fontSize: mob ? 14 : 17 }}>
                {MOF[mi - 1]} {yi}
              </span>
              <NavB onClick={nextM}>›</NavB>
            </div>
            {tab !== 'goals' && (<button
              onClick={clearMonth}
              title="Borrar todos los movimientos de este mes"
              style={{
                background: 'transparent',
                border: `1px solid ${P.bd}`,
                color: P.sb,
                borderRadius: 8,
                padding: mob ? '5px 9px' : '6px 11px',
                fontSize: mob ? 11 : 12,
                cursor: 'pointer',
                fontWeight: 500,
              }}
            >
              🗑️ Vaciar mes
            </button>)}
            {tab !== 'goals' && tx.some((t) => t.imported && t.scope !== 'grupo') && (
              <button
                onClick={clearImported}
                title="Borrar todos los movimientos importados"
                style={{
                  background: 'transparent',
                  border: `1px solid ${P.rd}44`,
                  color: P.rd,
                  borderRadius: 8,
                  padding: mob ? '5px 9px' : '6px 11px',
                  fontSize: mob ? 11 : 12,
                  cursor: 'pointer',
                  fontWeight: 500,
                }}
              >
                ↩ Deshacer importación
              </button>
            )}
          </div>
        )}
        {personBar}
        {tab === 'dashboard' && (
          <>
            <HomeTab
              mob={mob}
              cur={cur}
              totIn={totIn}
              totOut={totOut}
              totSav={totSav}
              bal={bal}
              byCat={byCat}
              tripMonth={tripMonth}
              onGoTrips={() => setTab('goals')}
              mtx={mtx}
              carry={carry}
              budgets={settings.budgets || {}}
              onEdit={openEdit}
              customCats={mergedCustomCats}
              isGroup={viewScope !== 'personal'}
              activeTx={activeTx}
              month={month}
              onRegister={registerRecurring}
              onSkipService={skipServiceMonth}
              onUnregister={unregisterRecurring}
              onRemoveSerie={removeRecurringSerie}
              onPauseSerie={pauseRecurringSerie}
              favorites={favorites}
              onUseFav={openPrefill}
              onRemoveFav={removeFavorite}
              pendingTx={pendingTx}
              onMarkPaid={markPaid}
              onAdd={openAdd}
              onSeeAll={() => setTab('movs')}
              cards={settings.cards}
              onGoFilter={goToFilter}
            />
            <InsightsTab
              mob={mob}
              cur={cur}
              activeTx={activeTx}
              month={month}
              byCat={byCat}
              totIn={totIn}
              totOut={totOut}
              totSav={totSav}
              carry={carry}
              isGroup={viewScope !== 'personal'}
              mtx={mtx}
              budgets={settings.budgets || {}}
              saveBudgets={(b) => saveSettings({ budgets: b })}
              onAdd={openAdd}
              customCats={mergedCustomCats}
              onGoFilter={goToFilter}
              hideHero
            />
          </>
        )}
        {tab === 'movs' && (
          <MovimientosTab
            mob={mob}
            mesProps={{
              mob,
              cur,
              activeTx: personTx,
              totIn,
              month,
              onAdd: openAdd,
              onEdit: openEdit,
              onRegister: registerRecurring,
              onUnregister: unregisterRecurring,
              onMovePrev: moveRecurringToPrev,
              onRemoveSerie: removeRecurringSerie,
              onPauseSerie: pauseRecurringSerie,
              onExport: () => exportCSV(true),
              cards: settings.cards,
              onGoFilter: goToFilter,
            }}
            diariosProps={{
              mob,
              cur,
              activeTx: personTx,
              month,
              onAdd: openAdd,
              onEdit: openEdit,
              onExport: () => exportCSV(true),
              customCats: mergedCustomCats,
              pendingFilter,
              cards: settings.cards || [],
            }}
          />
        )}
        {tab === 'perfil' && (
          <PerfilTab
            onExportAll={() => exportCSV(false)}
            onExportMonth={() => exportCSV(true)}
            onImport={() => setShowImport(true)}
            cards={settings.cards || []}
            onSaveCards={(c) => saveSettings({ cards: c })}
            theme={settings.theme || 'light'}
            onToggleTheme={() => saveSettings({ theme: settings.theme === 'dark' ? 'light' : 'dark' })}
            scopeLabel={
              viewScope === 'personal'
                ? '👤 Personal'
                : '👥 ' + (myGroups.find((g) => g.id === viewScope)?.name || 'Grupo')
            }
            onOpenSpaces={() => setMenuOpen(true)}
            onOpenCats={() => setShowCats(true)}
          />
        )}
        {tab === 'goals' && (
          <GoalsTab
            mob={mob}
            cur={cur}
            goals={goals}
            addGoal={addGoalFn}
            updGoal={updateGoalFn}
            delGoal={delGoalFn}
            totIn={totIn}
            totOut={totOut}
            efund={settings.efund || { expenses: {}, saved: 0 }}
            setEfund={(ef) => saveSettings({ efund: ef })}
            savings={settings.savings || []}
            setSavings={(s) => saveSettings({ savings: s })}
            usdBuys={tx
              .filter((t) => t.usd > 0)
              .sort((a, b) => (b.date || '').localeCompare(a.date || ''))}
            delTx={delTxFn}
            activeTx={personTx}
            month={month}
            onGoFilter={goToFilter}
            onAdd={openAdd}
            userName={user.displayName || user.email}
            cards={settings.cards || []}
            trips={tripsByScope[viewScope] || []}
            saveTrips={saveTrips}
            investments={investmentsByScope[viewScope] || []}
            saveInvestments={saveInvestments}
            scopeTx={activeTx}
            onEdit={openEdit}
          />
        )}
      </main>


      {/* Bottom nav */}
      <nav
        style={{
          position: 'fixed',
          bottom: 0,
          left: 0,
          right: 0,
          background: P.cd,
          borderTop: `1px solid ${P.bd}`,
          display: 'flex',
          justifyContent: 'space-around',
          alignItems: 'center',
          height: 56,
          zIndex: 100,
        }}
      >
        {[
          { id: 'dashboard', l: 'Dashboard', e: '📊' },
          { id: 'movs', l: 'Movimientos', e: '📝' },
        ].map((t) => (
          <button
            key={t.id}
            onClick={() => setTab(t.id)}
            style={{
              background: 'transparent',
              border: 'none',
              color: tab === t.id ? P.ac : P.sb,
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              gap: 3,
              cursor: 'pointer',
              padding: '4px 10px',
              fontSize: 10,
              fontWeight: tab === t.id ? 600 : 500,
            }}
          >
            <span style={{ fontSize: 16, width: 34, height: 26, borderRadius: 10, background: tab === t.id ? P.ab : 'transparent', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>{t.e}</span>
            {t.l}
          </button>
        ))}

        <button
          onClick={() => setShowQuickAdd(true)}
          style={{
            background: P.ac,
            border: 'none',
            color: '#fff',
            width: 52,
            height: 52,
            borderRadius: 18,
            marginTop: -26,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            fontSize: 26,
            fontWeight: 700,
            cursor: 'pointer',
            boxShadow: '0 4px 14px rgba(0,0,0,0.28)',
            flexShrink: 0,
          }}
          aria-label="Agregar movimiento"
        >
          +
        </button>

        {[
          { id: 'goals', l: 'Metas', e: '🎯' },
          { id: 'perfil', l: 'Config', e: '⚙️' },
        ].map((t) => (
          <button
            key={t.id}
            onClick={() => setTab(t.id)}
            style={{
              background: 'transparent',
              border: 'none',
              color: tab === t.id ? P.ac : P.sb,
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              gap: 3,
              cursor: 'pointer',
              padding: '4px 10px',
              fontSize: 10,
              fontWeight: tab === t.id ? 600 : 500,
            }}
          >
            <span style={{ fontSize: 16, width: 34, height: 26, borderRadius: 10, background: tab === t.id ? P.ab : 'transparent', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>{t.e}</span>
            {t.l}
          </button>
        ))}
      </nav>

      {/* Botón flotante: bot que clasifica solo */}
      <button
        onClick={() => setShowBot(true)}
        title="Escribí un movimiento y lo clasifico solo"
        style={{
          position: 'fixed',
          right: 16,
          bottom: 72,
          width: 52,
          height: 52,
          borderRadius: '50%',
          background: P.cd,
          border: `1px solid ${P.bd}`,
          boxShadow: '0 4px 14px rgba(0,0,0,0.22)',
          fontSize: 24,
          cursor: 'pointer',
          zIndex: 90,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
        }}
      >
        💸
      </button>

      {showQuickAdd && (
        <div
          onClick={() => setShowQuickAdd(false)}
          style={{
            position: 'fixed',
            inset: 0,
            background: 'rgba(0,0,0,0.45)',
            zIndex: 200,
            display: 'flex',
            alignItems: 'flex-end',
            justifyContent: 'center',
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              background: P.cd,
              width: '100%',
              maxWidth: 480,
              borderRadius: '20px 20px 0 0',
              padding: '20px 16px calc(20px + env(safe-area-inset-bottom))',
              display: 'flex',
              flexDirection: 'column',
              gap: 10,
            }}
          >
            <div style={{ fontSize: 15, fontWeight: 700, color: P.tx, textAlign: 'center', marginBottom: 6 }}>
              ¿Qué querés agregar?
            </div>
            {[
              { type: 'gasto', l: 'Gasto', e: '💸', c: P.rd },
              { type: 'ingreso', l: 'Ingreso', e: '💰', c: P.gn },
              { type: 'ahorro', l: 'Ahorro', e: '🏦', c: P.ac },
            ].map((o) => (
              <button
                key={o.type}
                onClick={() => {
                  setShowQuickAdd(false);
                  openAdd(o.type);
                }}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 12,
                  background: P.bg,
                  border: `1px solid ${P.bd}`,
                  borderRadius: 14,
                  padding: '14px 16px',
                  cursor: 'pointer',
                  textAlign: 'left',
                }}
              >
                <span style={{ fontSize: 20 }}>{o.e}</span>
                <span style={{ fontSize: 15, fontWeight: 700, color: o.c }}>{o.l}</span>
              </button>
            ))}
            <button
              onClick={() => setShowQuickAdd(false)}
              style={{
                background: 'transparent',
                border: 'none',
                color: P.sb,
                fontSize: 13,
                fontWeight: 600,
                padding: '8px 0 0',
                cursor: 'pointer',
              }}
            >
              Cancelar
            </button>
          </div>
        </div>
      )}

      {/* Modal */}
      {modal && (
        <TxModal
          mode={modal}
          initial={editItem}
          cur={cur}
          onSave={modal === 'edit' ? updateTxFn : addTx}
          onDelete={modal === 'edit' ? () => delTxFn(editItem) : null}
          onClose={() => {
            setModal(null);
            setEditItem(null);
          }}
          mob={mob}
          defScope={settings.defScope}
          setDefScope={(s) => saveSettings({ defScope: s })}
          myGroups={myGroups}
          viewScope={viewScope}
          customCats={mergedCustomCats}
          userName={user.displayName || user.email}
          onSaveFav={saveFavorite}
          knownCards={[
            ...new Set(
              [...tx, ...allGroupTx].map((t) => t.card).filter(Boolean)
            ),
          ]}
          knownMembers={[
            ...new Set(allGroupTx.map((t) => t.member).filter(Boolean)),
          ]}
          savedCards={settings.cards || []}
          onAddCard={(name) => {
            const cs = settings.cards || [];
            if (!name || cs.some((c) => c.name === name)) return;
            saveSettings({ cards: [...cs, { id: String(Date.now()), name, cierre: '', vencimiento: '' }] });
          }}
          knownClients={mergedClients}
          onAddClient={saveClient}
          onAddSub={addSubcategory}
          allTx={[...tx, ...allGroupTx]}
          tripsAll={tripsByScope}
        />
      )}

      {showImport && (
        <ImportModal
          mob={mob}
          onImport={importTx}
          groups={myGroups}
          defaultDest={viewScope}
          customCats={mergedCustomCats}
          userName={user.displayName || user.email}
          initial={importInit}
          existingTx={[...tx, ...allGroupTx]}
          onNewCats={async (nuevas) => {
            // Categorías/subcategorías nuevas del archivo: se suman a las de
            // todos (saveCustomCats las guarda en el usuario y en sus grupos)
            const cc = JSON.parse(JSON.stringify(mergedCustomCats));
            nuevas.forEach(({ type, n, s }) => {
              if (!cc[type]) cc[type] = [];
              let entry = cc[type].find((c) => c.n === n);
              if (!entry) {
                const base = getCats(type, mergedCustomCats).find((c) => c.n === n);
                entry = { n, i: base?.i || '🏷️', s: [] };
                cc[type].push(entry);
              }
              s.forEach((x) => {
                if (!(entry.s || []).includes(x)) entry.s = [...(entry.s || []), x];
              });
            });
            await saveCustomCats(cc);
          }}
          onClose={() => {
            setShowImport(false);
            setImportInit(null);
          }}
        />
      )}

      {showCats && (
        <CategoryManager
          mob={mob}
          customCats={mergedCustomCats}
          onSave={saveCustomCats}
          scopeLabel={
            viewScope === 'personal'
              ? '👤 Se guardan en tu espacio personal'
              : '👥 Se guardan en ' + (myGroups.find((g) => g.id === viewScope)?.name || 'el grupo') + ', las ve todo el grupo'
          }
          onClose={() => setShowCats(false)}
        />
      )}

      {showBot && (
        <BotModal
          mob={mob}
          cur={cur}
          customCats={mergedCustomCats}
          clients={mergedClients}
          onClose={() => setShowBot(false)}
          onResult={(guess) => {
            setShowBot(false);
            openAdd(guess.type, guess);
          }}
          onList={(list) => {
            setShowBot(false);
            setImportInit(list);
            setShowImport(true);
          }}
        />
      )}

      {showExchange && (
        <ExchangeModal
          mob={mob}
          onSave={(t) => {
            addTx(t);
            // Suma el USD comprado al ítem editable "Dólares" en Patrimonio (Metas)
            if (t.usd > 0) {
              const cur2 = settings.savings || [];
              const idx = cur2.findIndex((s) => s.cur === 'USD' && s.name === 'Dólares');
              const next =
                idx >= 0
                  ? cur2.map((s, i) => (i === idx ? { ...s, amount: s.amount + t.usd } : s))
                  : [...cur2, { id: 'sv-usd-' + Date.now(), name: 'Dólares', amount: t.usd, cur: 'USD' }];
              saveSettings({ savings: next });
            }
            setShowExchange(false);
          }}
          onClose={() => setShowExchange(false)}
        />
      )}
    </div>
  );
}

/* ── COMPRAR DÓLARES (cambio de moneda) ── */
function ExchangeModal({ mob, onSave, onClose }) {
  const [usd, setUsd] = useState('');
  const [rate, setRate] = useState('');
  const [date, setDate] = useState(td());
  const [source, setSource] = useState('cuenta'); // cuenta | ahorro
  const usdN = Number(String(usd).replace(',', '.'));
  const rateN = Number(String(rate).replace(',', '.'));
  const pesos = usdN > 0 && rateN > 0 ? Math.round(usdN * rateN) : 0;

  const iS = {
    background: P.c2,
    border: `1px solid ${P.bd}`,
    color: P.tx,
    padding: '12px 14px',
    borderRadius: 12,
    fontSize: 16,
    width: '100%',
    boxSizing: 'border-box',
  };

  const save = () => {
    if (!usdN || usdN <= 0 || !rateN || rateN <= 0) {
      notify('Completá los dólares y la cotización.', 'error');
      return;
    }
    onSave({
      // Si sale de la cuenta del mes -> ahorro (resta del balance).
      // Si sale de un ahorro/fondo que ya tenía -> cambio (no toca el mes).
      type: source === 'ahorro' ? 'cambio' : 'ahorro',
      cat: 'Dólares',
      sub: 'Compra USD',
      amt: pesos,
      usd: usdN,
      rate: rateN,
      desc: `Compré US$ ${usdN} a $${rateN}`,
      date,
      cur: 'ARS',
      scope: 'personal',
    });
  };

  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        background: 'rgba(42,38,33,0.25)',
        display: 'flex',
        alignItems: mob ? 'flex-end' : 'center',
        justifyContent: 'center',
        zIndex: 200,
        backdropFilter: 'blur(6px)',
      }}
      onClick={onClose}
    >
      <div
        style={{
          background: P.cd,
          borderRadius: mob ? '22px 22px 0 0' : 22,
          padding: mob ? '18px 16px 28px' : 26,
          width: '100%',
          maxWidth: mob ? '100%' : 420,
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div style={{ fontSize: 17, fontWeight: 700, marginBottom: 4 }}>
          💱 Comprar dólares
        </div>
        <p style={{ fontSize: 12, color: P.sb, margin: '4px 0 16px' }}>
          Se registra como ahorro: resta de tus pesos y suma a tus dólares. No
          cuenta como gasto.
        </p>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div>
            <Lbl>Dólares (US$)</Lbl>
            <input
              type="text"
              inputMode="decimal"
              placeholder="0"
              value={usd}
              onChange={(e) => setUsd(e.target.value)}
              autoFocus
              style={iS}
            />
          </div>
          <div>
            <Lbl>Cotización ($ por dólar)</Lbl>
            <input
              type="text"
              inputMode="decimal"
              placeholder="0"
              value={rate}
              onChange={(e) => setRate(e.target.value)}
              style={iS}
            />
          </div>
          <div
            style={{
              background: P.bg,
              borderRadius: 12,
              padding: '12px 14px',
              textAlign: 'center',
            }}
          >
            <div style={{ fontSize: 10, color: P.sb }}>TE SALE</div>
            <div style={{ fontSize: 24, fontWeight: 700, color: P.ac }}>
              {fmt(pesos, 'ARS')}
            </div>
          </div>
          <div>
            <Lbl>¿De dónde sale la plata?</Lbl>
            <div style={{ display: 'flex', gap: 6 }}>
              {[
                ['cuenta', 'De mi cuenta'],
                ['ahorro', 'De un ahorro/fondo'],
              ].map(([id, l]) => (
                <button
                  key={id}
                  onClick={() => setSource(id)}
                  style={{
                    flex: 1,
                    background: source === id ? P.ac : P.c2,
                    color: source === id ? '#fff' : P.tx,
                    border: `1px solid ${source === id ? P.ac : P.bd}`,
                    borderRadius: 10,
                    padding: '9px',
                    fontSize: 12,
                    fontWeight: 600,
                    cursor: 'pointer',
                  }}
                >
                  {l}
                </button>
              ))}
            </div>
            <div style={{ fontSize: 10, color: P.sb, marginTop: 5 }}>
              {source === 'cuenta'
                ? 'Resta de tus pesos del mes (cuenta como ahorro).'
                : 'No toca el balance del mes (solo mueve tu ahorro a dólares).'}
            </div>
          </div>
          <div>
            <Lbl>Fecha</Lbl>
            <input
              type="date"
              value={date}
              onChange={(e) => setDate(e.target.value)}
              style={iS}
            />
          </div>
        </div>

        <div style={{ display: 'flex', gap: 8, marginTop: 18 }}>
          <button
            onClick={onClose}
            style={{
              flex: 1,
              background: P.c2,
              border: `1px solid ${P.bd}`,
              color: P.tx,
              padding: '12px',
              borderRadius: 14,
              cursor: 'pointer',
              fontSize: 13,
              fontWeight: 600,
            }}
          >
            Cancelar
          </button>
          <button
            onClick={save}
            style={{
              flex: 2,
              background: P.ac,
              border: 'none',
              color: '#fff',
              padding: '12px',
              borderRadius: 14,
              cursor: 'pointer',
              fontSize: 13,
              fontWeight: 600,
            }}
          >
            Guardar compra
          </button>
        </div>
      </div>
    </div>
  );
}

/* ── PERSONALIZADOR DE CATEGORÍAS ── */
function CategoryManager({ mob, customCats, onSave, onClose, scopeLabel }) {
  const [type, setType] = useState('gasto');
  const [draft, setDraft] = useState(() =>
    JSON.parse(JSON.stringify(customCats || {}))
  );
  const [newCat, setNewCat] = useState('');
  const [newEmoji, setNewEmoji] = useState('🏷️');
  const [subInputs, setSubInputs] = useState({});

  const cats = getCats(type, draft);
  const isCustomCat = (name) => (draft[type] || []).some((c) => c.n === name);
  const customSubsOf = (name) => {
    const c = (draft[type] || []).find((x) => x.n === name);
    return new Set(c ? c.s : []);
  };

  const addCategory = () => {
    const n = newCat.trim();
    if (!n) return;
    if (cats.some((c) => c.n.toLowerCase() === n.toLowerCase())) {
      notify('Ya tenés una categoría con ese nombre.', 'error');
      return;
    }
    const d = { ...draft };
    d[type] = [...(d[type] || []), { n, i: newEmoji || '🏷️', s: [] }];
    setDraft(d);
    setNewCat('');
    setNewEmoji('🏷️');
  };

  const delCategory = (name) => {
    if (!window.confirm(`¿Borrar la categoría "${name}"?`)) return;
    const d = { ...draft };
    d[type] = (d[type] || []).filter((c) => c.n !== name);
    setDraft(d);
  };

  const addSub = (catName) => {
    const val = (subInputs[catName] || '').trim();
    if (!val) return;
    const d = { ...draft };
    const arr = d[type] ? d[type].map((c) => ({ ...c, s: [...c.s] })) : [];
    let cat = arr.find((c) => c.n === catName);
    if (!cat) {
      cat = { n: catName, i: '🏷️', s: [] };
      arr.push(cat);
    }
    if (!cat.s.includes(val)) cat.s.push(val);
    d[type] = arr;
    setDraft(d);
    setSubInputs({ ...subInputs, [catName]: '' });
  };

  const delSub = (catName, sub) => {
    const d = { ...draft };
    d[type] = (d[type] || []).map((c) =>
      c.n === catName ? { ...c, s: c.s.filter((x) => x !== sub) } : c
    );
    setDraft(d);
  };

  const inp = {
    background: P.c2,
    border: `1px solid ${P.bd}`,
    color: P.tx,
    padding: '8px 10px',
    borderRadius: 9,
    fontSize: 13,
    boxSizing: 'border-box',
  };

  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        background: 'rgba(42,38,33,0.25)',
        display: 'flex',
        alignItems: mob ? 'flex-end' : 'center',
        justifyContent: 'center',
        zIndex: 200,
        backdropFilter: 'blur(6px)',
      }}
      onClick={onClose}
    >
      <div
        style={{
          background: P.cd,
          borderRadius: mob ? '22px 22px 0 0' : 22,
          padding: mob ? '18px 16px 28px' : 26,
          width: '100%',
          maxWidth: mob ? '100%' : 500,
          maxHeight: mob ? '92vh' : '88vh',
          overflowY: 'auto',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            marginBottom: 12,
          }}
        >
          <span style={{ fontSize: 17, fontWeight: 700 }}>🏷️ Categorías</span>
          <button
            onClick={onClose}
            style={{
              background: 'transparent',
              border: 'none',
              fontSize: 18,
              cursor: 'pointer',
              color: P.sb,
            }}
          >
            ✕
          </button>
        </div>

        {scopeLabel && (
          <div style={{ fontSize: 11, color: P.sb, background: P.c2, borderRadius: 8, padding: '6px 10px', marginBottom: 12 }}>
            {scopeLabel}
          </div>
        )}

        {/* Tipo */}
        <div
          style={{
            display: 'flex',
            background: P.c2,
            borderRadius: 12,
            padding: 3,
            marginBottom: 14,
            border: `1px solid ${P.bd}`,
          }}
        >
          {[
            ['gasto', '📉 Gasto', P.rd],
            ['ingreso', '📈 Ingreso', P.gn],
            ['ahorro', '🏦 Ahorro', P.ac],
          ].map(([id, l, color]) => (
            <button
              key={id}
              onClick={() => setType(id)}
              style={{
                flex: 1,
                background: type === id ? color : 'transparent',
                border: 'none',
                color: type === id ? '#fff' : P.sb,
                padding: '8px',
                borderRadius: 10,
                cursor: 'pointer',
                fontSize: mob ? 12 : 13,
                fontWeight: 600,
              }}
            >
              {l}
            </button>
          ))}
        </div>

        {/* Nueva categoría */}
        <div style={{ display: 'flex', gap: 6, marginBottom: 16 }}>
          <input
            value={newEmoji}
            onChange={(e) => setNewEmoji(e.target.value)}
            maxLength={2}
            style={{ ...inp, width: 48, textAlign: 'center' }}
          />
          <input
            placeholder="Nueva categoría…"
            value={newCat}
            onChange={(e) => setNewCat(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && addCategory()}
            style={{ ...inp, flex: 1 }}
          />
          <button
            onClick={addCategory}
            style={{
              background: P.ac,
              color: '#fff',
              border: 'none',
              borderRadius: 9,
              padding: '0 14px',
              fontSize: 13,
              fontWeight: 600,
              cursor: 'pointer',
            }}
          >
            Agregar
          </button>
        </div>

        {/* Lista de categorías */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {cats.map((c) => (
            <div
              key={c.n}
              style={{
                border: `1px solid ${P.bd}`,
                borderRadius: 12,
                padding: 12,
              }}
            >
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  marginBottom: 8,
                }}
              >
                <span style={{ fontWeight: 600, fontSize: 14 }}>
                  {c.i} {c.n}
                  {isCustomCat(c.n) && !CATS[type].some((b) => b.n === c.n) && (
                    <span style={{ fontSize: 10, color: P.sb }}> · tuya</span>
                  )}
                </span>
                {isCustomCat(c.n) && !CATS[type].some((b) => b.n === c.n) && (
                  <button
                    onClick={() => delCategory(c.n)}
                    title="Borrar categoría"
                    style={{
                      background: 'transparent',
                      border: 'none',
                      cursor: 'pointer',
                      fontSize: 13,
                    }}
                  >
                    🗑️
                  </button>
                )}
              </div>
              <div
                style={{
                  display: 'flex',
                  flexWrap: 'wrap',
                  gap: 5,
                  marginBottom: 8,
                }}
              >
                {c.s.map((sub) => {
                  const removable = customSubsOf(c.n).has(sub);
                  return (
                    <span
                      key={sub}
                      style={{
                        background: P.c2,
                        border: `1px solid ${P.bd}`,
                        borderRadius: 8,
                        padding: '3px 8px',
                        fontSize: 11,
                        display: 'flex',
                        alignItems: 'center',
                        gap: 4,
                      }}
                    >
                      {sub}
                      {removable && (
                        <span
                          onClick={() => delSub(c.n, sub)}
                          style={{ cursor: 'pointer', color: P.rd }}
                        >
                          ✕
                        </span>
                      )}
                    </span>
                  );
                })}
              </div>
              <div style={{ display: 'flex', gap: 6 }}>
                <input
                  placeholder="Nueva subcategoría…"
                  value={subInputs[c.n] || ''}
                  onChange={(e) =>
                    setSubInputs({ ...subInputs, [c.n]: e.target.value })
                  }
                  onKeyDown={(e) => e.key === 'Enter' && addSub(c.n)}
                  style={{ ...inp, flex: 1, fontSize: 12, padding: '6px 9px' }}
                />
                <button
                  onClick={() => addSub(c.n)}
                  style={{
                    background: P.c2,
                    border: `1px solid ${P.bd}`,
                    color: P.tx,
                    borderRadius: 9,
                    padding: '0 12px',
                    fontSize: 12,
                    cursor: 'pointer',
                  }}
                >
                  +
                </button>
              </div>
            </div>
          ))}
        </div>

        <div style={{ display: 'flex', gap: 8, marginTop: 18 }}>
          <button
            onClick={onClose}
            style={{
              flex: 1,
              background: P.c2,
              border: `1px solid ${P.bd}`,
              color: P.tx,
              padding: '12px',
              borderRadius: 14,
              cursor: 'pointer',
              fontSize: 13,
              fontWeight: 600,
            }}
          >
            Cancelar
          </button>
          <button
            onClick={() => {
              onSave(draft);
              onClose();
            }}
            style={{
              flex: 2,
              background: P.ac,
              border: 'none',
              color: '#fff',
              padding: '12px',
              borderRadius: 14,
              cursor: 'pointer',
              fontSize: 13,
              fontWeight: 600,
            }}
          >
            Guardar cambios
          </button>
        </div>
      </div>
    </div>
  );
}

/* ── IMPORT MODAL ── */
function ImportModal({ mob, onImport, onClose, groups = [], defaultDest, customCats, userName, initial, existingTx = [], onNewCats }) {
  const [parsed, setParsed] = useState(null);
  const [rows, setRows] = useState([]);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(null);
  const [fileName, setFileName] = useState('');
  const [dest, setDest] = useState(defaultDest || 'personal');
  const [parsing, setParsing] = useState(false);
  // De quién son los movimientos (solo espacios compartidos): 'auto' = lo que
  // diga el archivo (columna "quién pagó"), si no, quien importa
  const [whoMode, setWhoMode] = useState('auto');
  const destGroup = groups.find((g) => g.id === dest);
  const groupMembers = Array.from(new Set([userName, ...((destGroup && destGroup.memberNames) || [])].filter(Boolean)));
  // "Mica", "mica b.", "MICAELA", "mica@gmail.com" → "Mica Bertola" del grupo.
  // Sin acentos ni mayúsculas, por nombre completo, nombre de pila o el
  // principio del nombre. Si no coincide con nadie del grupo → null (y queda
  // a nombre de quien sube el archivo).
  const matchMember = (raw) => {
    const norm = (x) => String(x || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
    const r = norm(raw).split('@')[0].replace(/[._-]+/g, ' ').trim();
    if (!r) return null;
    const first = (x) => x.split(' ')[0];
    return (
      groupMembers.find((m) => norm(m) === r) ||
      groupMembers.find((m) => first(norm(m)) === first(r)) ||
      groupMembers.find((m) => first(norm(m)).length >= 3 && first(r).length >= 3 && (first(r).startsWith(first(norm(m))) || first(norm(m)).startsWith(first(r)))) ||
      null
    );
  };
  const memberFor = (r) => (whoMode === 'auto' ? matchMember(r.member) || userName : whoMode);

  // ¿Ya está cargado? Mismo tipo y monto, con fecha a 3 días o menos, en el
  // espacio al que se importa. Esas filas vienen destildadas con un aviso.
  const findDup = (r, d) => {
    const pool = existingTx.filter((t) => (d === 'personal' ? !t.groupId : t.groupId === d));
    const ms = (x) => Date.parse(String(x).slice(0, 10));
    return pool.find(
      (t) => t.type === r.type && Math.abs((t.amt || 0) - (r.amt || 0)) < 0.01 && (t.cur || 'ARS') === (r.cur || 'ARS') &&
        Math.abs(ms(t.date) - ms(r.date)) <= 3 * 86400000
    ) || null;
  };
  const withDups = (list, d) =>
    list.map((r) => {
      const m = findDup(r, d);
      const was = !!r._dup;
      return { ...r, _dup: m, _include: m && !was ? false : !m && was ? true : r._include };
    });
  // Completa categoría y subcategoría de cada fila: el PDF trae cosas como
  // "Supermercado" (que es subcategoría de Alimentación) y muchas filas vienen
  // sin subcategoría; se usan las mismas palabras clave que el bot 💸.
  const fixCats = (r, fileCats) => {
    const type = r.type || 'gasto';
    const cats = getCats(type, customCats);
    const low = (x) => String(x || '').trim().toLowerCase();
    let cat = String(r.cat || '').trim();
    let sub = String(r.sub || '').trim();
    if (cat && !cats.some((c) => c.n === cat)) {
      const byName = cats.find((c) => low(c.n) === low(cat));
      const parent = cats.find((c) => (c.s || []).some((x) => low(x) === low(cat)));
      if (byName) cat = byName.n;
      // "Supermercado" sin subcategoría → Alimentación › Supermercado. Pero si
      // el archivo trae su propia subcategoría ("Mascotas › Veterinaria"), es
      // una categoría nueva aunque el nombre exista como subcategoría en otra
      else if (parent && (!fileCats || !sub)) {
        sub = sub || (parent.s || []).find((x) => low(x) === low(cat));
        cat = parent.n;
      } else if (!fileCats) cat = '';
      // En Excel/CSV una categoría que no existe es nueva: se crea al importar
    }
    const catObj = cats.find((c) => c.n === cat);
    if (catObj && sub) {
      const subOk = (catObj.s || []).find((x) => low(x) === low(sub));
      if (subOk) sub = subOk;
      else if (!fileCats) sub = '';
    }
    if (fileCats && cat && !catObj) return { ...r, cat, sub };
    if (!cat || !sub) {
      const g = guessTransaction(`${type === 'ingreso' ? 'cobré' : type === 'ahorro' ? 'ahorré' : 'gasté'} ${r.desc || ''}`, {
        categories: { gasto: getCats('gasto', customCats), ingreso: getCats('ingreso', customCats), ahorro: getCats('ahorro', customCats) },
      });
      if (g.type === type) {
        if (!cat) {
          cat = g.cat;
          sub = g.sub || '';
        } else if (g.sub && (g.cat === cat || (cat === 'Compras' && !fileCats))) {
          // "Compras" es lo que pone el PDF cuando no reconoce el comercio:
          // si las palabras clave encuentran algo más preciso, gana eso
          cat = g.cat;
          sub = g.sub;
        }
      }
    }
    if (!cat) cat = type === 'gasto' && cats.some((c) => c.n === 'Compras') ? 'Compras' : cats[0]?.n || '';
    const okSub = (cats.find((c) => c.n === cat)?.s || []).includes(sub);
    return { ...r, cat, sub: okSub || (fileCats && sub) ? sub : '' };
  };
  const loadParsed = (res) => {
    setParsed(res);
    // Si el archivo dice quién pagó cada movimiento, se usa eso; si no, todo
    // queda a nombre de quien lo está subiendo
    setWhoMode('auto');
    setRows(
      withDups((res.valid || []).map((t, i) => ({ ...fixCats(t, res.fileCats), _id: i, _include: true })), dest)
    );
  };
  // Si cambia el espacio de destino, se vuelven a buscar los repetidos
  useEffect(() => {
    setRows((rs) => withDups(rs, dest));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dest]);
  const updateRow = (id, patch) =>
    setRows((rs) => rs.map((r) => (r._id === id ? { ...r, ...patch } : r)));
  // Movimientos leídos de una foto desde el bot: llegan ya armados
  useEffect(() => {
    if (initial) {
      setFileName('Foto');
      loadParsed(initial);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const [ocrPct, setOcrPct] = useState(null);

  const handleFile = (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    setFileName(file.name);
    setError(null);
    setParsed(null);
    setRows([]);
    const isExcel = /\.xlsx?$/i.test(file.name);
    const isPDF = /\.pdf$/i.test(file.name);
    const isImage = /^image\//.test(file.type) || /\.(jpe?g|png|webp|heic)$/i.test(file.name);
    if (isImage) {
      setParsing(true);
      setOcrPct(0);
      ocrImage(file, setOcrPct)
        .then((raw) => {
          const res = parsePhotoList(raw, {
            gasto: getCats('gasto', customCats),
            ingreso: getCats('ingreso', customCats),
            ahorro: getCats('ahorro', customCats),
          });
          if (!res.valid.length) setError('No encontré movimientos en la foto. Probá con una captura más nítida, sin recortar los montos.');
          else loadParsed(res);
        })
        .catch((err) => {
          console.error('OCR error:', err);
          setError('No se pudo leer la foto. Revisá la conexión (la primera vez descarga el lector) y probá de nuevo.');
        })
        .finally(() => {
          setParsing(false);
          setOcrPct(null);
        });
      return;
    }
    const reader = new FileReader();
    reader.onerror = () => setError('No se pudo abrir el archivo.');
    if (isExcel) {
      reader.onload = async () => {
        try {
          const XLSX = await import('xlsx');
          const wb = XLSX.read(reader.result, { type: 'array' });
          const ws = wb.Sheets[wb.SheetNames[0]];
          const aoa = XLSX.utils.sheet_to_json(ws, {
            header: 1,
            raw: false,
            defval: '',
          });
          const headers = (aoa[0] || []).map((h) => String(h));
          const rows = aoa
            .slice(1)
            .filter((r) => r.some((c) => String(c).trim() !== ''));
          const res = mapParsedRows(headers, rows);
          if (!res.valid.length && !res.invalid.length)
            setError('No se encontraron filas de datos en el Excel.');
          else loadParsed(res);
        } catch (err) {
          setError(err.message || 'No se pudo leer el Excel.');
        }
      };
      reader.readAsArrayBuffer(file);
    } else if (isPDF) {
      reader.onload = async () => {
        setParsing(true);
        try {
          const res = await parseBankPDF(reader.result);
          if (!res.valid.length && !res.invalid.length)
            setError('No se encontraron movimientos en el PDF.');
          else loadParsed(res);
        } catch (err) {
          setError(err.message || 'No se pudo leer el PDF.');
        }
        setParsing(false);
      };
      reader.readAsArrayBuffer(file);
    } else {
      reader.onload = () => {
        try {
          const res = mapImportRows(reader.result);
          if (!res.valid.length && !res.invalid.length)
            setError('No se encontraron filas de datos en el archivo.');
          else loadParsed(res);
        } catch (err) {
          setError(err.message || 'No se pudo leer el archivo.');
        }
      };
      reader.readAsText(file, 'UTF-8');
    }
  };

  const includedRows = rows.filter((r) => r._include);

  // Categorías y subcategorías del archivo que todavía no existen: se crean
  // al importar y se comparten con todo el grupo
  const newCatsOf = (list) => {
    const out = {};
    list.forEach((r) => {
      const type = r.type || 'gasto';
      if (!r.cat) return;
      const c = getCats(type, customCats).find((x) => x.n === r.cat);
      if (c && (!r.sub || (c.s || []).includes(r.sub))) return;
      const k = type + '|' + r.cat;
      if (!out[k]) out[k] = { type, n: r.cat, s: [] };
      if (r.sub && !out[k].s.includes(r.sub)) out[k].s.push(r.sub);
    });
    return Object.values(out);
  };

  const confirm = async () => {
    if (!includedRows.length) return;
    setBusy(true);
    try {
      const nuevas = newCatsOf(includedRows);
      if (nuevas.length && onNewCats) await onNewCats(nuevas);
      const result = await onImport(
        includedRows.map(({ _id, _include, _dup, ...t }) =>
          ({ ...(destGroup ? { ...t, member: memberFor(t) } : t), ...(_dup ? { dupOk: true } : {}) })
        ),
        dest
      );
      setDone(result);
    } catch (err) {
      setError('Error al importar: ' + (err && (err.code || err.message)));
    }
    setBusy(false);
  };

  const box = {
    background: P.cd,
    borderRadius: mob ? '22px 22px 0 0' : 22,
    padding: mob ? '18px 16px 28px' : 26,
    width: '100%',
    maxWidth: mob ? '100%' : 480,
    maxHeight: mob ? '92vh' : '88vh',
    overflowY: 'auto',
  };
  const btn = (bg, color) => ({
    flex: 1,
    background: bg,
    border: bg === P.c2 ? `1px solid ${P.bd}` : 'none',
    color,
    padding: '12px',
    borderRadius: 14,
    cursor: 'pointer',
    fontSize: 13,
    fontWeight: 600,
  });

  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        background: 'rgba(42,38,33,0.25)',
        display: 'flex',
        alignItems: mob ? 'flex-end' : 'center',
        justifyContent: 'center',
        zIndex: 200,
        backdropFilter: 'blur(6px)',
      }}
      onClick={onClose}
    >
      <div style={box} onClick={(e) => e.stopPropagation()}>
        <div style={{ fontSize: 17, fontWeight: 700, marginBottom: 4 }}>
          📥 Importar movimientos
        </div>

        {done !== null ? (
          <div style={{ textAlign: 'center', padding: '24px 0' }}>
            <div style={{ fontSize: 40 }}>✅</div>
            <div style={{ fontSize: 16, fontWeight: 600, margin: '10px 0' }}>
              {done.imported} movimiento{done.imported === 1 ? '' : 's'} importado{done.imported === 1 ? '' : 's'}
            </div>
            {done.skipped > 0 && (
              <div style={{ fontSize: 12, color: P.sb, marginBottom: 10 }}>
                {done.skipped} ya existían y se saltaron
              </div>
            )}
            <button onClick={onClose} style={btn(P.ac, '#fff')}>
              Listo
            </button>
          </div>
        ) : (
          <>
            <p style={{ fontSize: 12, color: P.sb, margin: '6px 0 8px' }}>
              Subí un <b>resumen bancario PDF</b> (Macro, Supervielle, Galicia),
              un archivo <b>Excel / CSV</b> con columnas <b>fecha</b> y <b>monto</b>,
              o una <b>foto o captura</b> de tus movimientos (Mercado Pago, home banking, etc.).
            </p>
            <button
              onClick={() => {
                const csv = [
                  'fecha,concepto,categoria,tipo,monto',
                  '01/07/2026,Supermercado Dia,Supermercado,Egreso,15000',
                  '01/07/2026,Sueldo julio,Trabajo,Ingreso,500000',
                  '02/07/2026,Netflix,Entretenimiento,Egreso,8500',
                  '02/07/2026,Nafta,Transporte,Egreso,20000',
                ].join('\n');
                const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
                const url = URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = url;
                a.download = 'plantilla_miplata.csv';
                a.click();
                URL.revokeObjectURL(url);
              }}
              style={{
                background: 'transparent',
                border: `1px solid ${P.bd}`,
                color: P.sb,
                borderRadius: 8,
                padding: '6px 12px',
                fontSize: 11,
                cursor: 'pointer',
                marginBottom: 12,
                display: 'flex',
                alignItems: 'center',
                gap: 6,
              }}
            >
              📋 Descargar plantilla CSV
            </button>

            <label
              style={{
                display: 'block',
                border: `1.5px dashed ${P.bd}`,
                borderRadius: 12,
                padding: '18px',
                textAlign: 'center',
                cursor: 'pointer',
                background: P.c2,
                fontSize: 13,
                color: P.tx,
                marginBottom: 14,
              }}
            >
              {parsing ? (ocrPct != null ? `🔎 Leyendo la foto… ${ocrPct || ''}${ocrPct ? '%' : ''}` : '⏳ Leyendo PDF…') : fileName ? `📄 ${fileName}` : '📂 PDF del banco · Excel · CSV · Foto'}
              <input
                type="file"
                accept=".csv,.txt,.xlsx,.xls,.pdf,text/csv,image/*"
                onChange={handleFile}
                style={{ display: 'none' }}
              />
            </label>

            <div style={{ marginBottom: 14 }}>
              <div style={{ fontSize: 12, color: P.sb, marginBottom: 6 }}>
                Importar a:
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                {[{ id: 'personal', name: '👤 Personal' }].concat(
                  groups.map((g) => ({ id: g.id, name: '👥 ' + g.name }))
                ).map((d) => (
                  <button
                    key={d.id}
                    onClick={() => setDest(d.id)}
                    style={{
                      background: dest === d.id ? P.ac : P.c2,
                      color: dest === d.id ? '#fff' : P.tx,
                      border: `1px solid ${dest === d.id ? P.ac : P.bd}`,
                      borderRadius: 10,
                      padding: '7px 12px',
                      fontSize: 12,
                      fontWeight: 600,
                      cursor: 'pointer',
                    }}
                  >
                    {d.name}
                  </button>
                ))}
              </div>
            </div>

            {destGroup && (
              <div style={{ marginBottom: 14 }}>
                <div style={{ fontSize: 12, color: P.sb, marginBottom: 6 }}>
                  ¿De quién son estos movimientos?
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                  {[{ id: 'auto', name: '🔎 Detectar' }].concat(groupMembers.map((m) => ({ id: m, name: '👤 ' + m + (m === userName ? ' (vos)' : '') }))).map((o) => (
                    <button
                      key={o.id}
                      onClick={() => setWhoMode(o.id)}
                      style={{ background: whoMode === o.id ? P.pu : P.c2, color: whoMode === o.id ? '#fff' : P.tx, border: `1px solid ${whoMode === o.id ? P.pu : P.bd}`, borderRadius: 10, padding: '7px 12px', fontSize: 12, fontWeight: 600, cursor: 'pointer' }}
                    >
                      {o.name}
                    </button>
                  ))}
                </div>
                {whoMode === 'auto' && (
                  <div style={{ fontSize: 10, color: P.sb, marginTop: 4 }}>
                    {rows.some((r) => r.member)
                      ? `Usa la columna "quién pagó" del archivo; las filas sin nombre (o con alguien que no es del grupo) quedan a nombre de ${String(userName).split(' ')[0]}.`
                      : `El archivo no dice quién pagó: quedan a nombre de ${String(userName).split(' ')[0]}, que lo está subiendo.`}
                    {rows.length > 0 && (() => {
                      const c = {};
                      rows.filter((r) => r._include).forEach((r) => { const w = memberFor(r); c[w] = (c[w] || 0) + 1; });
                      return ' Detectado: ' + Object.entries(c).map(([w, n]) => `${w.split(' ')[0]} (${n})`).join(', ') + '.';
                    })()}
                  </div>
                )}
              </div>
            )}

            {error && (
              <div
                style={{
                  background: P.rd + '14',
                  color: P.rd,
                  borderRadius: 10,
                  padding: '10px 12px',
                  fontSize: 12,
                  marginBottom: 12,
                }}
              >
                ⚠️ {error}
              </div>
            )}

            {parsed && (
              <div style={{ marginBottom: 14 }}>
                <div style={{ fontSize: 13, marginBottom: 8 }}>
                  <b style={{ color: P.gn }}>{includedRows.length}</b> de {rows.length} listos
                  para importar
                  {parsed.invalid.length > 0 && (
                    <>
                      {' · '}
                      <b style={{ color: P.rd }}>{parsed.invalid.length}</b> con
                      error
                    </>
                  )}
                </div>

                <div style={{ maxHeight: mob ? '42vh' : '46vh', overflowY: 'auto', border: `1px solid ${P.bd}`, borderRadius: 12 }}>
                  {rows.map((t) => {
                    const catOptions = getCats(t.type, customCats);
                    return (
                      <div
                        key={t._id}
                        style={{
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 5,
                          padding: '8px',
                          borderBottom: `1px solid ${P.bd}`,
                          opacity: t._include || t._dup ? 1 : 0.4,
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                          <input
                            type="checkbox"
                            checked={t._include}
                            onChange={(e) => updateRow(t._id, { _include: e.target.checked })}
                            style={{ flexShrink: 0, cursor: 'pointer' }}
                          />
                          <button
                            type="button"
                            onClick={() => updateRow(t._id, { type: t.type === 'gasto' ? 'ingreso' : 'gasto', cat: '', sub: '' })}
                            title="Tocá para cambiar entre gasto/ingreso"
                            style={{ background: 'transparent', border: 'none', fontSize: 15, cursor: 'pointer', flexShrink: 0, padding: 0 }}
                          >
                            {t.type === 'gasto' ? '📉' : '📈'}
                          </button>
                          <input
                            type="date"
                            value={t.date || ''}
                            onChange={(e) => updateRow(t._id, { date: e.target.value })}
                            style={{ background: P.c2, border: `1px solid ${P.bd}`, borderRadius: 6, color: P.tx, fontSize: 11, padding: '4px 3px', width: 108, flexShrink: 0 }}
                          />
                          <input
                            type="number"
                            value={t.amt ?? ''}
                            onChange={(e) => updateRow(t._id, { amt: Number(e.target.value) })}
                            style={{ background: P.c2, border: `1px solid ${P.bd}`, borderRadius: 6, color: P.tx, fontSize: 12, fontWeight: 600, padding: '4px 6px', flex: 1, minWidth: 0, textAlign: 'right' }}
                          />
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                          <select
                            value={catOptions.some((c) => c.n === t.cat) ? t.cat : ''}
                            onChange={(e) => {
                              const newCat = catOptions.find((c) => c.n === e.target.value);
                              const keepSub = newCat && (newCat.s || []).includes(t.sub);
                              updateRow(t._id, { cat: e.target.value, sub: keepSub ? t.sub : '' });
                            }}
                            style={{ background: P.c2, border: `1px solid ${P.bd}`, borderRadius: 6, color: P.tx, fontSize: 12, padding: '4px 4px', flex: 1, minWidth: 0, colorScheme: P.bg === P_DARK.bg ? 'dark' : 'light' }}
                          >
                            {!catOptions.some((c) => c.n === t.cat) && (
                              <option value="" style={{ background: P.cd, color: P.tx }}>{t.cat ? `🏷️ ${t.cat} (nueva)` : 'Categoría'}</option>
                            )}
                            {catOptions.map((c) => (
                              <option key={c.n} value={c.n} style={{ background: P.cd, color: P.tx }}>{c.i} {c.n}</option>
                            ))}
                          </select>
                          <select
                            value={t.sub || ''}
                            onChange={(e) => updateRow(t._id, { sub: e.target.value })}
                            style={{ background: P.c2, border: `1px solid ${P.bd}`, borderRadius: 6, color: P.tx, fontSize: 12, padding: '4px 4px', flex: 1, minWidth: 0, colorScheme: P.bg === P_DARK.bg ? 'dark' : 'light' }}
                          >
                            <option value="" style={{ background: P.cd, color: P.tx }}>Subcategoría</option>
                            {t.sub && !((catOptions.find((c) => c.n === t.cat)?.s) || []).includes(t.sub) && (
                              <option value={t.sub} style={{ background: P.cd, color: P.tx }}>{t.sub} (nueva)</option>
                            )}
                            {((catOptions.find((c) => c.n === t.cat)?.s) || []).map((s2) => (
                              <option key={s2} value={s2} style={{ background: P.cd, color: P.tx }}>{s2}</option>
                            ))}
                          </select>
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                          <input
                            type="text"
                            value={t.desc || ''}
                            onChange={(e) => updateRow(t._id, { desc: e.target.value })}
                            placeholder="Descripción"
                            style={{ background: P.c2, border: `1px solid ${P.bd}`, borderRadius: 6, color: P.tx, fontSize: 12, padding: '4px 6px', flex: 1, minWidth: 0 }}
                          />
                        </div>
                        {t._dup && (
                          <div style={{ fontSize: 11, color: P.am, background: P.am + '14', borderRadius: 8, padding: '6px 8px', display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                            <span style={{ flex: 1, minWidth: 160 }}>
                              ⚠️ ¿Ya está cargado? Tenés <b>{t._dup.desc || t._dup.cat}</b> por {fmt(t._dup.amt, t._dup.cur)} el {String(t._dup.date).slice(0, 10).split('-').reverse().slice(0, 2).join('/')}.
                            </span>
                            {!t._include && (
                              <span onClick={() => updateRow(t._id, { _include: true })} style={{ fontWeight: 700, cursor: 'pointer', textDecoration: 'underline' }}>
                                Es otro, importarlo
                              </span>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>

                {parsed.invalid.length > 0 && (
                  <div style={{ fontSize: 11, color: P.sb, marginTop: 10 }}>
                    Filas omitidas:{' '}
                    {parsed.invalid
                      .slice(0, 5)
                      .map((r) => `#${r.rowNum} (${r.reason})`)
                      .join(', ')}
                    {parsed.invalid.length > 5 ? '…' : ''}
                  </div>
                )}
              </div>
            )}

            <div style={{ display: 'flex', gap: 8 }}>
              <button onClick={onClose} style={btn(P.c2, P.tx)}>
                Cancelar
              </button>
              <button
                onClick={confirm}
                disabled={busy || !includedRows.length}
                style={{
                  ...btn(P.ac, '#fff'),
                  opacity: busy || !includedRows.length ? 0.5 : 1,
                  cursor:
                    busy || !includedRows.length
                      ? 'default'
                      : 'pointer',
                }}
              >
                {busy
                  ? 'Importando…'
                  : parsed
                  ? `Importar ${includedRows.length}`
                  : 'Importar'}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

/* ── BOT: clasifica texto libre con IA ── */
// Lee el texto de una foto (ticket, factura, captura de transferencia) y
// arma una frase para el bot: "Gasté 12500 en Supermercado Día". Busca el
// TOTAL (no el subtotal), la fecha y el nombre del comercio.
function readReceiptText(raw) {
  const lines = String(raw || '')
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  const money = (s) => {
    const out = [];
    // Saca CUIT, teléfonos, fechas y horas para que no parezcan montos
    const clean = s
      .replace(/\d{2}-?\d{8}-?\d/g, ' ')
      .replace(/\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}/g, ' ')
      .replace(/\d{1,2}:\d{2}(:\d{2})?/g, ' ');
    const re = /\d[\d.,]*/g;
    let m;
    while ((m = re.exec(clean))) {
      let v = m[0].replace(/[.,]$/, '');
      if (v.replace(/\D/g, '').length > 9) continue;
      if (/^\d{1,3}(\.\d{3})+$/.test(v)) v = v.replace(/\./g, '');
      else if (/^\d{1,3}(,\d{3})+$/.test(v)) v = v.replace(/,/g, '');
      const n = parseAmount(v);
      if (n > 0) out.push(n);
    }
    return out;
  };
  const near = (i) => {
    const a = money(lines[i]);
    return a.length ? a : lines[i + 1] ? money(lines[i + 1]) : [];
  };
  let amt = 0;
  // 1) Renglón TOTAL (el último, que suele ser "TOTAL A PAGAR"), nunca SUBTOTAL
  for (let i = lines.length - 1; i >= 0 && !amt; i--) {
    if (/total/i.test(lines[i]) && !/sub\s*-?\s*total/i.test(lines[i])) {
      const a = near(i);
      if (a.length) amt = Math.max(...a);
    }
  }
  // 2) Capturas de transferencias / pagos
  for (let i = 0; i < lines.length && !amt; i++) {
    if (/(importe|monto|a pagar|pagaste|transferiste|enviaste|recibiste|te transfiri|te envi|cobraste)/i.test(lines[i])) {
      const a = near(i);
      if (a.length) amt = Math.max(...a);
    }
  }
  // 3) Renglones con signo $
  if (!amt) {
    const a = lines.filter((l) => /\$/.test(l)).flatMap(money);
    if (a.length) amt = Math.max(...a);
  }

  let date = '';
  const dm = String(raw || '').match(/\b(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})\b/);
  if (dm) {
    const y = dm[3].length === 2 ? '20' + dm[3] : dm[3];
    const mo = Number(dm[2]);
    const d = Number(dm[1]);
    if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31 && +y >= 2000) {
      const iso = `${y}-${pad2(mo)}-${pad2(d)}`;
      if (iso <= td()) date = iso;
    }
  }

  const ingreso = /(recibiste|te transfiri|te envi|cobraste|acreditamos)/i.test(raw);
  const skip = /(cuit|iva|factura|ticket|fecha|hora|caja|cajero|tel|direcc|domicilio|ing\.? ?brutos|inicio|consumidor|comprobante|original|^c[oó]d|transferiste|recibiste|enviaste|pagaste|cobraste|transferencia|mercado ?pago|^(a|de|para) )/i;
  // En capturas de transferencias: "a Juan Pérez" / "de Falfer SRL"
  const who = lines.map((l) => l.match(/^(?:a|para|de)\s+([a-záéíóúñ][a-záéíóúñ .&'-]{2,})$/i)).find(Boolean);
  const name = (who ? who[1] : lines.find((l) => (l.match(/[a-záéíóúñ]/gi) || []).length >= 3 && !skip.test(l) && !/\d{3,}/.test(l)) || '')
    .replace(/[^a-záéíóúñü0-9 &.'-]/gi, '')
    .trim()
    .slice(0, 40);
  const nice = name ? name.charAt(0).toUpperCase() + name.slice(1).toLowerCase() : '';
  const n = Math.round(amt * 100) / 100;
  const phrase = !n ? '' : ingreso ? `Cobré ${n}${nice ? ' de ' + nice : ''}` : `Gasté ${n}${nice ? ' en ' + nice : ''}`;
  return { amt: n, date, phrase };
}

// Lee el texto de una imagen en el mismo navegador (Tesseract, gratis).
// La primera vez descarga el lector en español; después queda en caché.
async function ocrImage(file, onProgress) {
  const { createWorker } = await import('tesseract.js');
  const worker = await createWorker('spa', 1, {
    logger: (m) => {
      if (m.status === 'recognizing text' && onProgress) onProgress(Math.round((m.progress || 0) * 100));
    },
  });
  try {
    const { data } = await worker.recognize(file);
    return data.text || '';
  } finally {
    worker.terminate().catch(() => {});
  }
}

// ¿Es un ticket de compra? (tiene renglón TOTAL) → se carga un solo gasto
function looksLikeTicket(raw) {
  return String(raw || '')
    .split(/\r?\n/)
    .some((l) => /\btotal\b/i.test(l) && !/sub\s*-?\s*total/i.test(l));
}

// Captura con varios movimientos (actividad de Mercado Pago, home banking,
// Ualá...): devuelve una fila por cada renglón con monto, con fecha, gasto o
// ingreso según el signo/palabras, y categoría adivinada por el bot.
const PHOTO_MONTHS = { ene: 1, feb: 2, mar: 3, abr: 4, may: 5, jun: 6, jul: 7, ago: 8, sep: 9, set: 9, oct: 10, nov: 11, dic: 12 };
function parsePhotoList(raw, categories) {
  const today = td();
  const lines = String(raw || '')
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  const mkDate = (d, mo, y) => {
    if (!(mo >= 1 && mo <= 12 && d >= 1 && d <= 31)) return '';
    let yy = y ? (String(y).length === 2 ? 2000 + +y : +y) : +today.slice(0, 4);
    let iso = `${yy}-${pad2(mo)}-${pad2(d)}`;
    if (!y && iso > today) iso = `${yy - 1}-${pad2(mo)}-${pad2(d)}`;
    return iso <= today ? iso : '';
  };
  const dateIn = (l) => {
    const low = l.toLowerCase();
    if (/^hoy\b/.test(low)) return today;
    if (/^ayer\b/.test(low)) {
      const t = new Date(dayMs(today) - 86400000);
      return t.toISOString().slice(0, 10);
    }
    // Con punto solo si es día.mes.año: "4.250" es un monto, no el 4 de febrero
    let m = l.match(/\b(\d{1,2})[/-](\d{1,2})(?:[/-](\d{2,4}))?\b/) || l.match(/\b(\d{1,2})\.(\d{1,2})\.(\d{2,4})\b/);
    if (m) return mkDate(+m[1], +m[2], m[3]);
    m = low.match(/\b(\d{1,2})\s*(?:de\s+)?(ene|feb|mar|abr|may|jun|jul|ago|sep|set|oct|nov|dic)[a-z]*\.?(?:\s*(?:de\s+)?(\d{4}))?/);
    if (m) return mkDate(+m[1], PHOTO_MONTHS[m[2]], m[3]);
    return '';
  };
  // Montos con pinta de plata: con $ / US$, o con separador de miles o decimales
  const moneyRe = /([+\-−–]?)\s*(US\$|U\$S|USD|\$)?\s*(\d{1,3}(?:[.,]\d{3})+(?:[.,]\d{1,2})?|\d+[.,]\d{2}\b|\d+)/gi;
  const amountIn = (l) => {
    const clean = l
      .replace(/\b\d{1,2}[/-]\d{1,2}([/-]\d{2,4})?\b|\b\d{1,2}\.\d{1,2}\.\d{2,4}\b/g, ' ')
      .replace(/\d{1,2}:\d{2}(:\d{2})?\s*(hs|h)?/gi, ' ');
    let best = null;
    let m;
    moneyRe.lastIndex = 0;
    while ((m = moneyRe.exec(clean))) {
      const hasCur = !!m[2];
      let v = m[3];
      const formatted = /[.,]/.test(v);
      if (!hasCur && !formatted) continue; // "2 cuotas", "Nro 1234": no es plata
      if (v.replace(/\D/g, '').length > 10) continue;
      if (/^\d{1,3}(\.\d{3})+(,\d{1,2})?$/.test(v)) v = v.replace(/\./g, '').replace(',', '.');
      else if (/^\d{1,3}(,\d{3})+(\.\d{1,2})?$/.test(v)) v = v.replace(/,/g, '');
      else v = v.replace(',', '.');
      const n = Number(v);
      if (!(n > 0)) continue;
      if (!best || n > best.amt) best = { amt: n, sign: m[1], usd: /US|U\$S/i.test(m[2] || '') || /\bUSD\b|US\$/.test(l) };
    }
    return best;
  };
  const SKIP = /(saldo|disponible|\btotal\b|subtotal|l[ií]mite|cuotas? de|tasa|cft|tna|tea|rendimiento diario)/i;
  const INC = /(recib|ingres|cobr|acredit|deposit|sueldo|haberes|reintegro|devoluci|te (transfiri|envi|pag)|rendimiento|intereses ganados)/i;
  const textOf = (l) =>
    l
      .replace(/\b\d{1,2}[/-]\d{1,2}([/-]\d{2,4})?\b|\b\d{1,2}\.\d{1,2}\.\d{2,4}\b/g, ' ')
      .replace(moneyRe, ' ')
      .replace(/\d{1,2}:\d{2}(:\d{2})?\s*(hs|h)?/gi, ' ')
      .replace(/[^a-záéíóúñü0-9 &.'-]/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  const valid = [];
  const invalid = [];
  let curDate = '';
  let pending = []; // renglones de texto sin monto (descripción del próximo monto)
  lines.forEach((l) => {
    const d = dateIn(l);
    const a = amountIn(l);
    if (d && !a) {
      curDate = d;
      // un renglón que es solo fecha no es descripción
      if (textOf(l).replace(/\b(hoy|ayer|de|lunes|martes|mi[eé]rcoles|jueves|viernes|s[aá]bado|domingo|[a-z]{3,}bre|enero|febrero|marzo|abril|mayo|junio|julio|agosto)\b/gi, '').trim().length < 3) return;
    }
    if (!a) {
      const t = textOf(l);
      if ((t.match(/[a-záéíóúñ]/gi) || []).length >= 3) pending = [...pending, t].slice(-2);
      return;
    }
    const ctx = [...pending, l].join(' ');
    pending = [];
    if (SKIP.test(l)) return;
    let desc = textOf(l);
    if ((desc.match(/[a-záéíóúñ]/gi) || []).length < 3) desc = '';
    // "Transferencia enviada" + "Juan Pérez": quedarse con lo más específico
    const ctxTxt = ctx.replace(l, '').trim();
    if (!desc) desc = textOf(ctxTxt);
    if (!desc) {
      invalid.push({ rowNum: l.slice(0, 20), reason: 'sin descripción' });
      return;
    }
    const isInc = a.sign === '+' || (a.sign === '' && INC.test(ctx));
    const type = isInc ? 'ingreso' : 'gasto';
    const g = guessTransaction(`${isInc ? 'cobré' : 'gasté'} ${ctx.replace(/[\d$.,+\-−–]+/g, ' ')}`, { categories, defaultCur: a.usd ? 'USD' : 'ARS' });
    let cat = g.type === type ? g.cat : (categories[type] || [])[0]?.n || 'Otros';
    let sub = g.type === type ? g.sub : '';
    // Sin coincidencia el bot devuelve la primera categoría (Alimentación):
    // para gastos que no reconoce es mejor "Compras", como el import de PDF
    const first = (categories[type] || [])[0]?.n;
    if (type === 'gasto' && !sub && cat === first && !new RegExp(first, 'i').test(ctx) && (categories.gasto || []).some((c) => c.n === 'Compras')) {
      cat = 'Compras';
      sub = '';
    }
    // "Transferencia enviada Juan Pérez" → "Juan Pérez"
    const short = desc.replace(/^(transferencia( enviada| recibida| realizada)?( a| de)?|transferiste a|te transfiri[oó]|pago( a| en| de)?|compra( en)?|env[ií]o de dinero( a)?|d[eé]bito( autom[aá]tico)?)\s+/i, '');
    if ((short.match(/[a-záéíóúñ]/gi) || []).length >= 3) desc = short;
    const nice = desc.charAt(0).toUpperCase() + desc.slice(1).toLowerCase();
    valid.push({
      type,
      cat,
      sub,
      amt: Math.round(a.amt * 100) / 100,
      desc: nice.slice(0, 60),
      date: dateIn(l) || curDate || today,
      cur: a.usd ? 'USD' : 'ARS',
      recurring: false,
      ...(type === 'gasto' ? { pay: 'transferencia' } : {}),
      imported: true,
    });
  });
  // Los rendimientos diarios (Mercado Pago, cuentas remuneradas) se juntan en
  // una sola fila por moneda: total del período, con la fecha del último día
  const isYield = (r) => r.type === 'ingreso' && (r.sub === 'Rendimientos' || /rendimiento|inter[eé]s/i.test(r.desc));
  const grouped = [];
  const yields = {};
  valid.forEach((r) => {
    if (!isYield(r)) return grouped.push(r);
    const g = yields[r.cur];
    if (!g) {
      yields[r.cur] = { ...r, _dates: [r.date] };
      grouped.push(yields[r.cur]);
    } else {
      g.amt = Math.round((g.amt + r.amt) * 100) / 100;
      g._dates.push(r.date);
      if (r.date > g.date) g.date = r.date;
    }
  });
  grouped.forEach((r) => {
    if (!r._dates) return;
    const ds = [...new Set(r._dates)].sort();
    const dd = (d) => d.slice(8, 10) + '/' + d.slice(5, 7);
    if (r._dates.length > 1) r.desc = ds.length > 1 ? `Rendimientos del ${dd(ds[0])} al ${dd(ds[ds.length - 1])}` : `Rendimientos (${r._dates.length})`;
    delete r._dates;
  });
  return { valid: grouped, invalid };
}

function BotModal({ mob, cur, customCats, clients = [], onClose, onResult, onList }) {
  const [text, setText] = useState('');
  const [error, setError] = useState(null);
  // Foto de un ticket / captura: se lee en el mismo celular (Tesseract, gratis)
  const fileRef = useRef(null);
  const [ocr, setOcr] = useState(null); // { busy, pct, date, note }
  const readPhoto = async (file) => {
    if (!file) return;
    setError(null);
    setOcr({ busy: true, pct: 0 });
    try {
      const raw = await ocrImage(file, (pct) => setOcr((o) => ({ ...o, busy: true, pct })));
      // Captura con varios movimientos (no un ticket) → lista para revisar
      if (onList && !looksLikeTicket(raw)) {
        const list = parsePhotoList(raw, {
          gasto: getCats('gasto', customCats),
          ingreso: getCats('ingreso', customCats),
          ahorro: getCats('ahorro', customCats),
        });
        if (list.valid.length >= 2) {
          setOcr(null);
          onList(list);
          return;
        }
      }
      const r = readReceiptText(raw);
      if (!r.amt) {
        setOcr(null);
        setError('No pude encontrar el total en la foto. Probá con una foto más derecha y con buena luz, o escribilo vos.');
        return;
      }
      setText(r.phrase);
      setOcr({ busy: false, date: r.date, note: true });
    } catch (e) {
      console.error('OCR error:', e);
      setOcr(null);
      setError('No se pudo leer la foto. Revisá la conexión (la primera vez descarga el lector) y probá de nuevo.');
    } finally {
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  const send = () => {
    const t = text.trim();
    if (!t) return;
    setError(null);
    try {
      const g = guessTransaction(t, {
        categories: {
          gasto: getCats('gasto', customCats),
          ingreso: getCats('ingreso', customCats),
          ahorro: getCats('ahorro', customCats),
        },
        clients,
        defaultCur: cur,
      });
      if (!g.amt) {
        setError('No encontré un monto en el texto. Probá poniendo el número, ej: "gasté 8500 en el super".');
        return;
      }
      onResult(ocr?.date ? { ...g, date: ocr.date } : g);
    } catch (e) {
      setError('No se pudo interpretar el mensaje. Probá describirlo distinto.');
    }
  };

  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        background: 'rgba(42,38,33,0.25)',
        display: 'flex',
        alignItems: mob ? 'flex-end' : 'center',
        justifyContent: 'center',
        zIndex: 200,
        backdropFilter: 'blur(6px)',
      }}
      onClick={onClose}
    >
      <div
        style={{
          background: P.cd,
          borderRadius: mob ? '22px 22px 0 0' : 22,
          padding: mob ? '18px 16px 28px' : 26,
          width: '100%',
          maxWidth: mob ? '100%' : 460,
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
          <span style={{ fontSize: 17, fontWeight: 700 }}>🤖 Escribí tu movimiento</span>
          <button onClick={onClose} style={{ background: 'transparent', border: 'none', fontSize: 18, cursor: 'pointer', color: P.sb }}>✕</button>
        </div>
        <p style={{ fontSize: 12, color: P.sb, margin: '0 0 12px' }}>
          Contame qué pasó y yo lo clasifico. Ej: <i>"gasté 8500 en el super"</i>, <i>"cobré 60000 de Falfer"</i>, <i>"pagué la luz 15000 con tarjeta"</i>.
        </p>
        <input ref={fileRef} type="file" accept="image/*" style={{ display: 'none' }} onChange={(e) => readPhoto(e.target.files?.[0])} />
        <button
          type="button"
          disabled={ocr?.busy}
          onClick={() => fileRef.current?.click()}
          style={{ width: '100%', marginBottom: 10, background: P.c2, border: `1px dashed ${P.bd}`, color: P.tx, padding: '11px', borderRadius: 14, cursor: ocr?.busy ? 'default' : 'pointer', fontSize: 13, fontWeight: 600 }}
        >
          {ocr?.busy ? `🔎 Leyendo la foto... ${ocr.pct ? ocr.pct + '%' : ''}` : '📷 Foto de un ticket o captura de tus movimientos'}
        </button>
        {ocr?.note && (
          <div style={{ fontSize: 11, color: P.sb, margin: '-4px 0 8px' }}>
            Esto leí de la foto{ocr.date ? ` (fecha ${ocr.date.split('-').reverse().join('/')})` : ''}. Revisalo, corregí lo que haga falta y tocá Clasificar.
          </div>
        )}
        <textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              send();
            }
          }}
          placeholder="Escribí acá..."
          autoFocus
          rows={3}
          style={{
            width: '100%',
            background: P.c2,
            border: `1px solid ${P.bd}`,
            borderRadius: 14,
            padding: '12px 14px',
            color: P.tx,
            fontSize: 14,
            resize: 'none',
            boxSizing: 'border-box',
            outline: 'none',
          }}
        />
        {error && (
          <div style={{ background: P.rd + '14', color: P.rd, borderRadius: 10, padding: '10px 12px', fontSize: 12, marginTop: 10 }}>
            ⚠️ {error}
          </div>
        )}
        <button
          onClick={send}
          disabled={!text.trim()}
          style={{
            width: '100%',
            marginTop: 12,
            background: P.ac,
            border: 'none',
            color: '#fff',
            padding: '14px',
            borderRadius: 14,
            cursor: !text.trim() ? 'default' : 'pointer',
            opacity: !text.trim() ? 0.5 : 1,
            fontSize: 14,
            fontWeight: 700,
          }}
        >
          Clasificar
        </button>
      </div>
    </div>
  );
}

/* ── LISTA DE MOVIMIENTOS + FILTROS ── */
function TxListTab({ mob, cur, activeTx, onEdit, customCats, onAdd }) {
  const [filter, setFilter] = useState('todos');
  const [quick, setQuick] = useState('todo');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [search, setSearch] = useState('');
  const [min, setMin] = useState('');
  const [max, setMax] = useState('');
  const [showFilters, setShowFilters] = useState(false);

  const activeCount =
    (filter !== 'todos' ? 1 : 0) +
    (quick !== 'todo' ? 1 : 0) +
    (from ? 1 : 0) +
    (to ? 1 : 0) +
    (search.trim() ? 1 : 0) +
    (min ? 1 : 0) +
    (max ? 1 : 0);

  const reset = () => {
    setFilter('todos');
    setQuick('todo');
    setFrom('');
    setTo('');
    setSearch('');
    setMin('');
    setMax('');
  };

  const p2 = (n) => String(n).padStart(2, '0');
  const quickBounds = () => {
    const now = new Date();
    const y = now.getFullYear();
    const mo = now.getMonth();
    const ymd = (d) =>
      `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
    if (quick === 'este-mes')
      return [`${y}-${p2(mo + 1)}-01`, `${y}-${p2(mo + 1)}-31`];
    if (quick === 'mes-anterior') {
      const d = new Date(y, mo - 1, 1);
      return [
        `${d.getFullYear()}-${p2(d.getMonth() + 1)}-01`,
        `${d.getFullYear()}-${p2(d.getMonth() + 1)}-31`,
      ];
    }
    if (quick === '30-dias') {
      const d = new Date(now);
      d.setDate(d.getDate() - 30);
      return [ymd(d), ymd(now)];
    }
    if (quick === 'este-anio') return [`${y}-01-01`, `${y}-12-31`];
    return [null, null];
  };

  const [qlo, qhi] = quickBounds();
  const lo = from || qlo;
  const hi = to || qhi;
  const s = search.trim().toLowerCase();

  const items = activeTx
    .filter((t) => t.cur === cur)
    .filter((t) => filter === 'todos' || t.type === filter)
    .filter((t) => !lo || String(t.date) >= lo)
    .filter((t) => !hi || String(t.date) <= hi)
    .filter(
      (t) =>
        !s ||
        `${t.desc || ''} ${t.cat || ''} ${t.sub || ''}`
          .toLowerCase()
          .includes(s)
    )
    .filter((t) => !min || t.amt >= Number(min))
    .filter((t) => !max || t.amt <= Number(max))
    .sort((a, b) => (String(a.date) < String(b.date) ? 1 : -1));

  const groups = {};
  items.forEach((t) => {
    const m = mk(t.date);
    if (!groups[m]) groups[m] = [];
    groups[m].push(t);
  });
  const months = Object.keys(groups).sort((a, b) => (a < b ? 1 : -1));

  const pill = (id, l, val, set) => (
    <button
      key={id}
      onClick={() => set(id)}
      style={{
        background: val === id ? P.ac : P.c2,
        color: val === id ? '#fff' : P.tx,
        border: `1px solid ${val === id ? P.ac : P.bd}`,
        borderRadius: 10,
        padding: '7px 11px',
        fontSize: 12,
        fontWeight: 600,
        cursor: 'pointer',
        whiteSpace: 'nowrap',
      }}
    >
      {l}
    </button>
  );

  const inp = {
    background: P.c2,
    border: `1px solid ${P.bd}`,
    color: P.tx,
    padding: '9px 11px',
    borderRadius: 10,
    fontSize: 13,
    width: '100%',
    boxSizing: 'border-box',
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <button
        onClick={() => setShowFilters((v) => !v)}
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          background: activeCount > 0 ? P.ac + '14' : P.cd,
          border: `1px solid ${activeCount > 0 ? P.ac : P.bd}`,
          color: activeCount > 0 ? P.ac : P.tx,
          borderRadius: 12,
          padding: '11px 14px',
          fontSize: 13,
          fontWeight: 600,
          cursor: 'pointer',
        }}
      >
        <span>
          🔎 Filtros
          {activeCount > 0 ? ` (${activeCount})` : ''}
        </span>
        <span style={{ fontSize: 11, color: P.sb }}>
          {showFilters ? '▲ ocultar' : '▼ mostrar'}
        </span>
      </button>
      {showFilters && (
      <Box>
        {activeCount > 0 && (
          <div style={{ textAlign: 'right', marginTop: -4, marginBottom: 6 }}>
            <button
              onClick={reset}
              style={{
                background: 'transparent',
                border: 'none',
                color: P.sb,
                fontSize: 11,
                cursor: 'pointer',
                padding: 0,
              }}
            >
              ↺ Limpiar
            </button>
          </div>
        )}
        {/* Tipo */}
        <div style={{ display: 'flex', gap: 6, marginBottom: 8 }}>
          {pill('todos', 'Todos', filter, setFilter)}
          {pill('ingreso', '📈 Ingresos', filter, setFilter)}
          {pill('gasto', '📉 Gastos', filter, setFilter)}
          {pill('ahorro', '🏦 Ahorro', filter, setFilter)}
        </div>
        {/* Fecha rápida */}
        <div
          style={{
            display: 'flex',
            gap: 6,
            flexWrap: 'wrap',
            marginBottom: 8,
          }}
        >
          {[
            ['todo', 'Todo'],
            ['este-mes', 'Este mes'],
            ['mes-anterior', 'Mes anterior'],
            ['30-dias', 'Últ. 30 días'],
            ['este-anio', 'Este año'],
          ].map(([id, l]) =>
            pill(id, l, quick, (v) => {
              setQuick(v);
              setFrom('');
              setTo('');
            })
          )}
        </div>
        {/* Buscar */}
        <input
          placeholder="🔍 Buscar concepto, categoría…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          style={{ ...inp, marginBottom: 8 }}
        />
        {/* Monto */}
        <div style={{ display: 'flex', gap: 6, marginBottom: 8 }}>
          <input
            type="number"
            placeholder="Monto mín."
            value={min}
            onChange={(e) => setMin(e.target.value)}
            style={inp}
          />
          <input
            type="number"
            placeholder="Monto máx."
            value={max}
            onChange={(e) => setMax(e.target.value)}
            style={inp}
          />
        </div>
        {/* Rango de fechas */}
        <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
          <input
            type="date"
            value={from}
            onChange={(e) => {
              setFrom(e.target.value);
              setQuick('todo');
            }}
            style={inp}
          />
          <span style={{ color: P.sb, fontSize: 12 }}>→</span>
          <input
            type="date"
            value={to}
            onChange={(e) => {
              setTo(e.target.value);
              setQuick('todo');
            }}
            style={inp}
          />
        </div>
        <button
          onClick={reset}
          style={{
            marginTop: 10,
            background: 'transparent',
            border: 'none',
            color: P.sb,
            fontSize: 12,
            cursor: 'pointer',
            padding: 0,
          }}
        >
          ↺ Restablecer filtros
        </button>
      </Box>
      )}

      <div style={{ fontSize: 11, color: P.sb, textAlign: 'center' }}>
        {items.length} movimiento{items.length === 1 ? '' : 's'} · tocá cualquiera
        para editar
      </div>
      {months.length === 0 ? (
        <Nil
          icon="🔍"
          t="No hay movimientos para mostrar"
          sub="Probá ajustar los filtros, o cargá uno nuevo."
          action="➕ Agregar movimiento"
          onAction={() => onAdd && onAdd('gasto')}
        />
      ) : (
        months.map((m) => {
          const list = groups[m];
          const inSum = list
            .filter((t) => t.type === 'ingreso')
            .reduce((s, t) => s + t.amt, 0);
          const outSum = list
            .filter((t) => t.type === 'gasto')
            .reduce((s, t) => s + t.amt, 0);
          const savSum = list
            .filter((t) => t.type === 'ahorro')
            .reduce((s, t) => s + t.amt, 0);
          return (
            <Box key={m}>
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  marginBottom: 8,
                }}
              >
                <span style={{ fontWeight: 600, fontSize: 13 }}>
                  {MOF[+m.slice(5) - 1]} {m.slice(0, 4)}
                </span>
                <span style={{ fontSize: 11 }}>
                  {inSum > 0 && (
                    <span style={{ color: P.gn }}>+{fmtS(inSum, cur)} </span>
                  )}
                  {outSum > 0 && (
                    <span style={{ color: P.rd }}>-{fmtS(outSum, cur)} </span>
                  )}
                  {savSum > 0 && (
                    <span style={{ color: P.ac }}>→{fmtS(savSum, cur)}</span>
                  )}
                </span>
              </div>
              {list.map((t) => (
                <TxRow
                  key={t.id}
                  t={t}
                  cur={cur}
                  mob={mob}
                  onClick={() => onEdit(t)}
                  customCats={customCats}
                />
              ))}
            </Box>
          );
        })
      )}
    </div>
  );
}

/* ── MES ── */
function PerfilTab({ onExportAll, onExportMonth, onImport, cards, onSaveCards, theme, onToggleTheme, scopeLabel, onOpenSpaces, onOpenCats }) {
  const [showAddCard, setShowAddCard] = useState(false);
  const [newCard, setNewCard] = useState({ name: '', cierre: '', vencimiento: '' });
  const [editingId, setEditingId] = useState(null);
  const [editCard, setEditCard] = useState(null);

  const sectionStyle = { background: P.cd, border: `1px solid ${P.bd}`, borderRadius: 16, padding: '4px 14px', marginBottom: 12 };
  const sectionTitle = (label) => (
    <div style={{ fontSize: 11, fontWeight: 700, color: P.sb, textTransform: 'uppercase', letterSpacing: 1, padding: '10px 0 4px' }}>{label}</div>
  );
  const row = (icon, label, onClick, color) => (
    <button onClick={onClick} style={{ display: 'flex', alignItems: 'center', gap: 12, width: '100%', background: 'transparent', border: 'none', borderBottom: `1px solid ${P.bd}`, padding: '14px 4px', cursor: 'pointer', textAlign: 'left' }}>
      <span style={{ fontSize: 20 }}>{icon}</span>
      <span style={{ fontSize: 14, fontWeight: 500, color: color || P.tx }}>{label}</span>
    </button>
  );

  const handleAddCard = () => {
    if (!newCard.name.trim()) return;
    onSaveCards([...(cards || []), { id: String(Date.now()), ...newCard }]);
    setNewCard({ name: '', cierre: '', vencimiento: '' });
    setShowAddCard(false);
  };

  const handleEditCard = () => {
    if (!editCard?.name?.trim()) return;
    onSaveCards((cards || []).map((c) => c.id === editingId ? { ...c, ...editCard } : c));
    setEditingId(null);
    setEditCard(null);
  };

  const startEdit = (c) => {
    setShowAddCard(false);
    setEditingId(c.id);
    setEditCard({ name: c.name, cierre: c.cierre, vencimiento: c.vencimiento });
  };

  const inputStyle = { width: '100%', background: P.c2, border: `1px solid ${P.bd}`, borderRadius: 10, padding: '9px 12px', fontSize: 13, color: P.tx, boxSizing: 'border-box', outline: 'none', marginBottom: 8 };

  return (
    <div style={{ paddingBottom: 80 }}>

      {/* Espacio y categorías */}
      <div style={sectionStyle}>
        {sectionTitle('Espacio')}
        <button onClick={onOpenSpaces} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', width: '100%', background: 'transparent', border: 'none', borderBottom: `1px solid ${P.bd}`, padding: '14px 4px', cursor: 'pointer', textAlign: 'left' }}>
          <span style={{ fontSize: 14, fontWeight: 500, color: P.tx }}>{scopeLabel}</span>
          <span style={{ fontSize: 13, color: P.ac, fontWeight: 600 }}>Cambiar ▾</span>
        </button>
        {row('🏷️', 'Categorías', onOpenCats)}
      </div>

      {/* Apariencia */}
      <div style={sectionStyle}>
        {sectionTitle('Apariencia')}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '12px 4px 14px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <span style={{ fontSize: 20 }}>{theme === 'dark' ? '🌙' : '☀️'}</span>
            <span style={{ fontSize: 14, fontWeight: 500, color: P.tx }}>Modo {theme === 'dark' ? 'oscuro' : 'claro'}</span>
          </div>
          <div
            onClick={onToggleTheme}
            style={{ width: 50, height: 28, borderRadius: 14, background: theme === 'dark' ? P.ac : P.bd, cursor: 'pointer', position: 'relative', flexShrink: 0, transition: 'background 0.2s' }}
          >
            <div style={{ width: 22, height: 22, borderRadius: '50%', background: '#fff', position: 'absolute', top: 3, left: theme === 'dark' ? 25 : 3, transition: 'left 0.2s', boxShadow: '0 1px 3px rgba(0,0,0,0.2)' }} />
          </div>
        </div>
      </div>

      {/* Tarjetas de crédito */}
      <div style={sectionStyle}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          {sectionTitle('Tarjetas de crédito')}
          <button
            onClick={() => setShowAddCard((v) => !v)}
            style={{ background: 'transparent', border: 'none', color: P.ac, fontSize: 13, fontWeight: 700, cursor: 'pointer', padding: '4px 0' }}
          >
            {showAddCard ? 'Cancelar' : '+ Agregar'}
          </button>
        </div>

        {showAddCard && (
          <div style={{ background: P.c2, borderRadius: 12, padding: 12, marginBottom: 10 }}>
            <input
              style={inputStyle}
              placeholder="Nombre (ej: Visa Macro)"
              value={newCard.name}
              onChange={(e) => setNewCard((v) => ({ ...v, name: e.target.value }))}
            />
            <div style={{ display: 'flex', gap: 8 }}>
              <input
                style={{ ...inputStyle, marginBottom: 0 }}
                type="number"
                min="1"
                max="31"
                placeholder="Día de cierre aprox. (ej: 15)"
                value={newCard.cierre}
                onChange={(e) => setNewCard((v) => ({ ...v, cierre: e.target.value }))}
              />
              <input
                style={{ ...inputStyle, marginBottom: 0 }}
                type="number"
                min="1"
                max="31"
                placeholder="Día de venc. aprox. (ej: 22)"
                value={newCard.vencimiento}
                onChange={(e) => setNewCard((v) => ({ ...v, vencimiento: e.target.value }))}
              />
            </div>
            <div style={{ fontSize: 11, color: P.sb, marginTop: 4 }}>
              Días aproximados: si tu tarjeta se mueve un poco cada mes, poné el día más cercano.
            </div>
            <button
              onClick={handleAddCard}
              style={{ marginTop: 10, width: '100%', background: P.ac, color: '#fff', border: 'none', borderRadius: 10, padding: '10px 0', fontSize: 13, fontWeight: 700, cursor: 'pointer' }}
            >
              Agregar tarjeta
            </button>
          </div>
        )}

        {(cards || []).length === 0 && !showAddCard ? (
          <div style={{ fontSize: 12, color: P.sb, textAlign: 'center', padding: '10px 0 14px' }}>Sin tarjetas agregadas</div>
        ) : (cards || []).map((c) => (
          <div key={c.id} style={{ borderTop: `1px solid ${P.bd}` }}>
            {editingId === c.id ? (
              <div style={{ background: P.c2, borderRadius: 12, padding: 12, margin: '8px 0' }}>
                <input
                  style={inputStyle}
                  placeholder="Nombre"
                  value={editCard.name}
                  onChange={(e) => setEditCard((v) => ({ ...v, name: e.target.value }))}
                />
                <div style={{ display: 'flex', gap: 8 }}>
                  <input
                    style={{ ...inputStyle, marginBottom: 0 }}
                    type="number"
                    min="1"
                    max="31"
                    placeholder="Día de cierre aprox."
                    value={editCard.cierre}
                    onChange={(e) => setEditCard((v) => ({ ...v, cierre: e.target.value }))}
                  />
                  <input
                    style={{ ...inputStyle, marginBottom: 0 }}
                    type="number"
                    min="1"
                    max="31"
                    placeholder="Día de venc. aprox."
                    value={editCard.vencimiento}
                    onChange={(e) => setEditCard((v) => ({ ...v, vencimiento: e.target.value }))}
                  />
                </div>
                <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
                  <button
                    onClick={() => { setEditingId(null); setEditCard(null); }}
                    style={{ flex: 1, background: P.bd, border: 'none', borderRadius: 10, padding: '9px 0', fontSize: 13, fontWeight: 600, color: P.tx, cursor: 'pointer' }}
                  >
                    Cancelar
                  </button>
                  <button
                    onClick={handleEditCard}
                    style={{ flex: 2, background: P.ac, border: 'none', borderRadius: 10, padding: '9px 0', fontSize: 13, fontWeight: 700, color: '#fff', cursor: 'pointer' }}
                  >
                    Guardar
                  </button>
                  <button
                    onClick={() => { onSaveCards((cards || []).filter((x) => x.id !== c.id)); setEditingId(null); }}
                    style={{ flex: 1, background: P.rb, border: 'none', borderRadius: 10, padding: '9px 0', fontSize: 13, fontWeight: 600, color: P.rd, cursor: 'pointer' }}
                  >
                    Borrar
                  </button>
                </div>
              </div>
            ) : (
              <div
                onClick={() => startEdit(c)}
                style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '10px 4px', cursor: 'pointer' }}
              >
                <div>
                  <div style={{ fontSize: 13, fontWeight: 600, color: P.tx }}>💳 {c.name}</div>
                  <div style={{ fontSize: 11, color: P.sb, marginTop: 2 }}>
                    Cierre: día {c.cierre || '—'} (aprox.) · Vence: día {c.vencimiento || '—'} (aprox.)
                  </div>
                </div>
                <span style={{ fontSize: 12, color: P.sb }}>✏️</span>
              </div>
            )}
          </div>
        ))}
      </div>

      {/* Exportar */}
      <div style={sectionStyle}>
        {sectionTitle('Exportar')}
        {row('📤', 'Exportar todo (CSV)', onExportAll)}
        {row('📅', 'Exportar mes actual (CSV)', onExportMonth)}
      </div>

      {/* Importar */}
      <div style={{ ...sectionStyle, marginBottom: 0 }}>
        {sectionTitle('Datos')}
        {row('📥', 'Importar datos', onImport)}
      </div>

    </div>
  );
}

const PAY_LABEL = { efectivo: 'Efectivo', transferencia: 'Transferencia', credito: 'Crédito' };
function catRowStyle(catName) {
  const isDark = P.bg === P_DARK.bg;
  const map = {
    'Alimentación': { c: '#E07840', bg: isDark ? 'rgba(224,120,64,.15)' : '#FFF0E8' },
    'Vivienda': { c: '#3A7BD5', bg: isDark ? 'rgba(58,123,213,.15)' : '#EAF0FF' },
    'Transporte': { c: P.gn, bg: isDark ? 'rgba(46,196,160,.12)' : '#E6F5F0' },
    'Bienestar': { c: P.gn, bg: isDark ? 'rgba(46,196,160,.08)' : '#EAF8F5' },
    'Entretenimiento': { c: '#8B5CF6', bg: isDark ? 'rgba(139,92,246,.15)' : '#F0EEFF' },
    'Compras': { c: '#D4678A', bg: isDark ? 'rgba(212,103,138,.15)' : '#FFF0F5' },
    'Obligaciones': { c: P.rd, bg: isDark ? 'rgba(232,113,94,.12)' : P.rb },
    'Tarjetas': { c: '#C9B89A', bg: isDark ? 'rgba(201,184,154,.1)' : '#FFF8E6' },
    'Negocio': { c: '#2B8A9E', bg: isDark ? 'rgba(43,138,158,.15)' : '#E6F4F7' },
  };
  if (map[catName]) return map[catName];
  const idx = Math.abs([...(catName || '')].reduce((a, c) => a + c.charCodeAt(0), 0)) % pal.length;
  return { c: pal[idx], bg: P.c2 };
}
function relDayLabel(d) {
  const todayS = td();
  const [ty, tm, tdd] = todayS.split('-').map(Number);
  const yd = new Date(ty, tm - 1, tdd - 1);
  const yestS = `${yd.getFullYear()}-${String(yd.getMonth() + 1).padStart(2, '0')}-${String(yd.getDate()).padStart(2, '0')}`;
  const [, m, dd] = d.split('-').map(Number);
  const mAbbr = MO[m - 1].toUpperCase();
  if (d === todayS) return { label: `HOY · ${dd} ${mAbbr}`, rel: 'hoy' };
  if (d === yestS) return { label: `AYER · ${dd} ${mAbbr}`, rel: 'ayer' };
  return { label: `${dd} ${mAbbr}`, rel: '' };
}

function DiariosTab({ mob, cur, activeTx, month, onAdd, onEdit, onExport, customCats, pendingFilter, cards = [], embedded = false, hidePills = false, excludeSpecial = false, defaultFilter = 'todos' }) {
  const [usdRates, setUsdRates] = useState(null);
  const [filter, setFilter] = useState(defaultFilter);
  const [showSearch, setShowSearch] = useState(false);
  const [q, setQ] = useState('');
  useEffect(() => {
    fetch('https://api.bluelytics.com.ar/v2/latest')
      .then((r) => r.json())
      .then((d) => setUsdRates({ venta: Math.round(d.oficial?.value_sell) }))
      .catch(() => {});
  }, []);
  useEffect(() => {
    if (!pendingFilter?.seq) return;
    if (pendingFilter.type) setFilter(pendingFilter.type);
    setQ(pendingFilter.q || '');
    setShowSearch(!!pendingFilter.q);
  }, [pendingFilter?.seq]);

  const isSuscOrCuota = (t) => {
    const s = (v) => (v || '').toLowerCase();
    const susc = t.susc === true || s(t.cat).includes('suscripci') || s(t.sub).includes('suscripci');
    const cuota = t.pay === 'credito' && t.cuotas > 1;
    return susc || cuota;
  };
  // "Todos" (sin excludeSpecial) muestra también los recurrentes; "Diarios" no
  const basePool = activeTx.filter(
    (t) =>
      mk(t.date) === month &&
      !(excludeSpecial && t.type === 'gasto' && t.recurring) &&
      !(excludeSpecial && t.type === 'gasto' && isSuscOrCuota(t)) &&
      // Los gastos de viaje no son de la vida diaria (se ven en "Todos" y en Metas > Viajes)
      !(excludeSpecial && t.type === 'gasto' && isTripTx(t))
  );
  // En "Todos" o al buscar (p. ej. tocando una categoría del Dashboard) sumar
  // también lo que el Dashboard cuenta en este mes: compras con tarjeta
  // facturadas acá (aunque sean del mes anterior) y cuotas.
  const pool = q.trim() || !excludeSpecial
    ? (() => {
        const ids = new Set(basePool.map((t) => t.id));
        return [...basePool, ...chargesForMonth(activeTx, month, cards, true).filter((t) => !ids.has(t.id))];
      })()
    : basePool;
  const FILTERS = [
    { id: 'ingreso', l: 'Ingresos' },
    { id: 'gasto', l: 'Gastos' },
    { id: 'ahorro', l: 'Ahorro' },
  ];
  let items = filter === 'todos' ? pool : pool.filter((t) => t.type === filter);
  if (q.trim()) {
    const qq = q.trim().toLowerCase();
    const subOf = (t) => (t.sub || 'Sin subcategoría').toLowerCase();
    // "Categoría · Subcategoría" (desde el Dashboard) = filtro exacto
    const [qCat, qSub] = qq.includes(' · ') ? qq.split(' · ') : [null, null];
    items = items.filter((t) =>
      qCat != null
        ? (t.cat || '').toLowerCase() === qCat && subOf(t) === qSub
        : (t.desc || '').toLowerCase().includes(qq) ||
          (t.cat || '').toLowerCase().includes(qq) ||
          subOf(t).includes(qq)
    );
  }
  items = [...items].sort((a, b) => String(b.date).localeCompare(String(a.date)));

  const toARS = (t) => (t.cur === 'USD' ? t.amt * ((usdRates?.venta) || 1200) : t.amt);
  const totalSel = items.reduce((s, t) => s + (t.type === 'gasto' ? -toARS(t) : toARS(t)), 0);
  const totalColor = filter === 'ingreso' ? P.gn : filter === 'gasto' ? P.rd : filter === 'ahorro' ? P.ac : (totalSel >= 0 ? P.gn : P.rd);

  const byDay = {};
  items.forEach((t) => {
    const d = String(t.date).slice(0, 10);
    if (!byDay[d]) byDay[d] = [];
    byDay[d].push(t);
  });
  const days = Object.keys(byDay).sort((a, b) => b.localeCompare(a));

  return (
    <div style={{ paddingBottom: 80 }}>
      {!embedded && (
        <div style={{ display: 'flex', alignItems: 'center', marginBottom: 14 }}>
          <span style={{ fontSize: 24, fontWeight: 800, color: P.tx }}>Movimientos</span>
        </div>
      )}

      {showSearch && (
        <input
          autoFocus
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Buscar por nombre o categoría..."
          style={{ width: '100%', background: P.cd, border: `1px solid ${P.bd}`, borderRadius: 12, padding: '10px 14px', fontSize: 13, color: P.tx, marginBottom: 12, boxSizing: 'border-box' }}
        />
      )}

      {!hidePills && (
        <div style={{ display: 'flex', gap: 8, overflowX: 'auto', paddingBottom: 4, marginBottom: 14 }}>
          {FILTERS.map((f) => (
            <button
              key={f.id}
              onClick={() => setFilter(f.id)}
              style={{
                flexShrink: 0,
                background: filter === f.id ? P.ac : P.cd,
                color: filter === f.id ? '#fff' : P.sb,
                border: filter === f.id ? 'none' : `1px solid ${P.bd}`,
                borderRadius: 20,
                padding: '8px 16px',
                fontSize: 12,
                fontWeight: 600,
                cursor: 'pointer',
                whiteSpace: 'nowrap',
              }}
            >
              {f.l}
            </button>
          ))}
          <button
            onClick={() => setShowSearch((v) => !v)}
            style={{ flexShrink: 0, width: 34, height: 34, borderRadius: '50%', background: showSearch ? P.ac : P.cd, color: showSearch ? '#fff' : P.tx, border: showSearch ? 'none' : `1px solid ${P.bd}`, fontSize: 14, cursor: 'pointer' }}
          >
            🔍
          </button>
        </div>
      )}

      <div style={{ fontSize: 13, color: P.sb, marginBottom: 12 }}>
        Total: <b style={{ color: totalColor, fontSize: 15 }}>{fmtS(totalSel)}</b>
      </div>

      {items.length === 0 ? (
        <Nil
          icon="✨"
          t="Sin movimientos"
          sub="Probá otro filtro o cargá uno nuevo."
          action="➕ Agregar movimiento"
          onAction={() => onAdd('gasto')}
        />
      ) : days.map((d) => {
        const dayTxs = byDay[d];
        const { label } = relDayLabel(d);
        return (
          <div key={d} style={{ marginBottom: 4 }}>
            <div style={{ fontSize: 11, fontWeight: 600, textTransform: 'uppercase', letterSpacing: 0.6, color: P.sb, marginBottom: 12 }}>
              {label}
            </div>
            {dayTxs.map((t) => {
              const isIn = t.type === 'ingreso';
              const isSav = t.type === 'ahorro';
              const { c: iconColor, bg: iconBg } = catRowStyle(t.cat);
              const emoji = (getCats(t.type, customCats).find((c) => c.n === t.cat) || {}).i || (isIn ? '💰' : isSav ? '🏦' : '🏷️');
              const amtColor = isIn ? P.gn : isSav ? P.ac : P.rd;
              const { rel } = relDayLabel(String(t.date).slice(0, 10));
              return (
                <div
                  key={t.id}
                  // Las cuotas vienen con el monto dividido: editar siempre el movimiento original
                  onClick={() => onEdit(activeTx.find((x) => x.id === t.id) || t)}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 12,
                    background: P.cd,
                    border: `1px solid ${P.bd}`,
                    borderRadius: 16,
                    padding: '14px 16px',
                    marginBottom: 8,
                    cursor: 'pointer',
                  }}
                >
                  <div style={{ width: 44, height: 44, borderRadius: 14, background: iconBg, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 19, flexShrink: 0 }}>
                    {emoji}
                  </div>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: 14, fontWeight: 600, color: P.tx, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {t.desc || t.cat}
                    </div>
                    <div style={{ fontSize: 12, fontWeight: 500, color: P.sb, marginTop: 2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {t.cat}{t.type === 'gasto' ? ` · ${t.sub || 'Sin subcategoría'}` : t.sub ? ` · ${t.sub}` : ''}{t.pay ? ` · ${PAY_LABEL[t.pay] || t.pay}` : ''}{t.cuotaInfo ? ` · cuota ${t.cuotaInfo}` : ''}{t.member ? ` · 👤 ${t.member.split(' ')[0]}` : ''}
                    </div>
                  </div>
                  <div style={{ textAlign: 'right', flexShrink: 0 }}>
                    <div style={{ fontSize: 15, fontWeight: 700, color: amtColor }}>
                      {isIn ? '+' : isSav ? '' : '−'}{fmtS(t.amt, t.cur)}
                    </div>
                    {rel && <div style={{ fontSize: 11, fontWeight: 500, color: P.sb, marginTop: 2 }}>{rel}</div>}
                  </div>
                </div>
              );
            })}
          </div>
        );
      })}
    </div>
  );
}

// Envuelve Mes + Diarios en una sola pantalla "Movimientos", con pills
// Diarios / Mes / Todos para elegir qué ver.
function MovimientosTab({ mob, mesProps, diariosProps }) {
  const [view, setView] = useState('todos');
  useEffect(() => {
    if (diariosProps.pendingFilter?.seq) setView('todos');
  }, [diariosProps.pendingFilter?.seq]);
  return (
    <div style={{ paddingBottom: 80 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 14 }}>
        <span style={{ fontSize: 24, fontWeight: 800, color: P.tx }}>Movimientos</span>
      </div>
      <div style={{ display: 'flex', gap: 8, marginBottom: 14 }}>
        {[
          { id: 'diarios', l: '📝 Diarios' },
          { id: 'mes', l: '📅 Mes' },
          { id: 'todos', l: '📋 Todos' },
        ].map((v) => (
          <button
            key={v.id}
            onClick={() => setView(v.id)}
            style={{
              flex: 1,
              background: view === v.id ? P.ac : P.cd,
              color: view === v.id ? '#fff' : P.sb,
              border: view === v.id ? 'none' : `1px solid ${P.bd}`,
              borderRadius: 12,
              padding: '10px 0',
              fontSize: 12,
              fontWeight: 700,
              cursor: 'pointer',
            }}
          >
            {v.l}
          </button>
        ))}
      </div>

      {view === 'mes' && <MesTab {...mesProps} />}
      {view === 'diarios' && (
        <DiariosTab {...diariosProps} embedded hidePills excludeSpecial defaultFilter="gasto" />
      )}
      {view === 'todos' && <DiariosTab {...diariosProps} embedded />}
    </div>
  );
}

function MesTab({
  mob, cur, activeTx, totIn, month, onAdd, onEdit, onRegister, onUnregister, onMovePrev, onRemoveSerie, onPauseSerie, onExport, cards = [], onGoFilter,
}) {
  const [usdRates, setUsdRates] = useState(null);
  const [pagoView, setPagoView] = useState(null);
  const [showByClient, setShowByClient] = useState(false);
  useEffect(() => {
    fetch('https://api.bluelytics.com.ar/v2/latest')
      .then((r) => r.json())
      .then((d) => setUsdRates({ compra: Math.round(d.oficial?.value_buy), venta: Math.round(d.oficial?.value_sell) }))
      .catch(() => {});
  }, []);
  const todayStr = (() => {
    const n = new Date();
    return `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, '0')}-${String(n.getDate()).padStart(2, '0')}`;
  })();
  const recSeries = {};
  activeTx.forEach((t) => {
    if (t.recurring && t.serieId) {
      const prev = recSeries[t.serieId];
      if (!prev || String(t.date) > String(prev.date)) recSeries[t.serieId] = t;
    }
  });
  // Suscripciones: recurrentes marcados como suscripción (toggle o categoría/
  // subcategoría "suscripción"). Se separan de "Recurrentes" para no duplicar.
  const isSusc = (t) => {
    const s = (v) => (v || '').toLowerCase();
    return t.susc === true || s(t.cat).includes('suscripci') || s(t.sub).includes('suscripci');
  };
  const recListAll = Object.values(recSeries).sort((a, b) =>
    (a.desc || a.cat) > (b.desc || b.cat) ? 1 : -1
  );
  const recSerieIds = new Set(Object.keys(recSeries));
  // Un solo listado de Recurrentes (antes se separaba en Fijos/Recurrentes
  // según si el monto variaba o no; se unificó porque en la práctica es lo
  // mismo, solo que algunos meses cambia el monto — y eso se edita
  // directamente tildando el mes y ajustando esa instancia).
  const recList = recListAll.filter((t) => !isSusc(t));
  const suscripciones = recListAll.filter((t) => isSusc(t));
  const doneThisMonth = (serieId) =>
    activeTx.some((t) => t.serieId === serieId && mk(t.date) === month && !t.pending);
  // Fecha del pago tildado en el mes visto (para mostrar "Pagado el 01/12")
  const paidDateThisMonth = (serieId) => {
    const p = activeTx.find((t) => t.serieId === serieId && mk(t.date) === month && !t.pending);
    return p ? String(p.date).slice(0, 10) : '';
  };
  const prevMonthName = MOF[Number(prevMk(month).slice(5, 7)) - 1];
  // Meses anteriores al visto que quedaron sin pagar (se pagan desde el Dashboard)
  const unpaidBySerie = {};
  serviceDues(activeTx).forEach((d) => (unpaidBySerie[d.tpl.serieId] = d.unpaid.filter((k) => k < month)));

  const ingresos =activeTx.filter((t) => t.type === 'ingreso' && mk(t.date) === month);

  const totalIngresos = ingresos.reduce((s, t) => s + (t.cur === 'USD' ? t.amt * ((usdRates?.venta) || 1200) : t.amt), 0);
  const ingresosPorMiembro = {};
  ingresos.forEach((t) => {
    const who = t.member || t.createdByName;
    if (!who) return;
    const v = t.cur === 'USD' ? t.amt * ((usdRates?.venta) || 1200) : t.amt;
    ingresosPorMiembro[who] = (ingresosPorMiembro[who] || 0) + v;
  });
  // Ingresos por cliente: agrupa por lo que se escribió en "Descripción"
  // (ej: nombre del cliente), útil sobre todo para ingresos de Trabajo
  const ingresosPorCliente = {};
  ingresos.forEach((t) => {
    const key = (t.desc || '').trim() || t.sub || t.cat;
    const v = t.cur === 'USD' ? t.amt * ((usdRates?.venta) || 1200) : t.amt;
    if (!ingresosPorCliente[key]) ingresosPorCliente[key] = { total: 0, items: [] };
    ingresosPorCliente[key].total += v;
    ingresosPorCliente[key].items.push(t);
  });
  const clientesOrdenados = Object.entries(ingresosPorCliente).sort((a, b) => b[1].total - a[1].total);
  const totalRecurrentes = recList.reduce((s, t) => s + (t.cur === 'USD' ? t.amt * ((usdRates?.venta) || 1200) : t.amt), 0);
  const totalSusc = suscripciones.reduce((s, t) => s + (t.cur === 'USD' ? t.amt * ((usdRates?.venta) || 1200) : t.amt), 0);

  // Cuotas del mes que viene
  const cuotasBase = activeTx.filter((t) => t.type === 'gasto' && t.pay === 'credito' && t.cuotas > 1 && t.cur === cur);
  const nextMonthKey = (() => {
    const [y, m] = month.split('-').map(Number);
    let ny = y, nm = m + 1;
    if (nm > 12) { nm = 1; ny += 1; }
    return `${ny}-${String(nm).padStart(2, '0')}`;
  })();
  const cuotasProximoMes = chargesForMonth(cuotasBase, nextMonthKey, cards);
  const totalCuotasProximoMes = cuotasProximoMes.reduce((s, t) => s + t.amt, 0);

  // Transferencias del mes (fecha del movimiento = este mes)
  const gastoTransferencia = activeTx
    .filter((t) => t.type === 'gasto' && t.pay === 'transferencia' && t.cur === cur && mk(t.date) === month)
    .sort((a, b) => String(b.date).localeCompare(String(a.date)));
  // Gasto de tarjeta FACTURADO este mes: cuotas + pagos únicos sueltos, por
  // tarjeta. Se excluye cualquier movimiento que pertenezca a una serie
  // recurrente (recurrentes, fijos o suscripciones), tenga o no seteados
  // los flags recurring/susc en esta instancia puntual — tienen su propia
  // sección aparte y no deben duplicarse acá.
  const gastoTarjeta = chargesForMonth(
    activeTx.filter(
      (t) =>
        t.type === 'gasto' &&
        t.pay === 'credito' &&
        t.cur === cur &&
        !t.recurring &&
        !isSusc(t) &&
        !(t.serieId && recSerieIds.has(t.serieId))
    ),
    month,
    cards
  ).sort((a, b) => String(b.date).localeCompare(String(a.date)));
  const gastoTarjetaPorTarjeta = {};
  gastoTarjeta.forEach((t) => {
    const card = t.card || 'Sin tarjeta';
    if (!gastoTarjetaPorTarjeta[card]) gastoTarjetaPorTarjeta[card] = { total: 0, items: [] };
    gastoTarjetaPorTarjeta[card].total += t.amt;
    gastoTarjetaPorTarjeta[card].items.push({ ...t, kind: t.cuotaInfo ? `Cuota ${t.cuotaInfo}` : 'Pago único' });
  });
  const totalGastoTransferencia = gastoTransferencia.reduce((s, t) => s + t.amt, 0);
  const totalGastoTarjeta = Object.values(gastoTarjetaPorTarjeta).reduce((s, g) => s + g.total, 0);

  const todayD = Number(todayStr.slice(8, 10));
  const monthNum = Number(todayStr.slice(5, 7));

  const SectionCard = ({ icon, label, total, color, onAgregar, children }) => (
    <div style={{ background: P.cd, border: `1px solid ${P.bd}`, borderRadius: 16, padding: '14px 14px 6px', marginBottom: 12 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 }}>
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <span style={{ fontSize: 16 }}>{icon}</span>
            <span style={{ fontSize: 15, fontWeight: 700, color: P.tx }}>{label}</span>
          </div>
          <div style={{ fontSize: 16, fontWeight: 700, color, marginTop: 2 }}>{fmtS(total)}</div>
        </div>
      </div>
      {children}
      <div style={{ fontSize: 10, color: P.sb, textAlign: 'center', padding: '8px 0 4px' }}>
        Tocá para editar
      </div>
    </div>
  );

  return (
    <div style={{ paddingBottom: 80 }}>

      {/* Tarjeta / Transferencia */}
      <div style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
        {[
          { key: 'tarjeta', icon: '💳', label: 'Tarjeta', total: totalGastoTarjeta },
          { key: 'transferencia', icon: '🏦', label: 'Transferencia', total: totalGastoTransferencia },
        ].map((p) => (
          <button
            key={p.key}
            onClick={() => setPagoView((v) => (v === p.key ? null : p.key))}
            style={{
              flex: 1,
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              gap: 2,
              background: pagoView === p.key ? P.ac : P.cd,
              border: pagoView === p.key ? 'none' : `1px solid ${P.bd}`,
              borderRadius: 10,
              padding: '9px 4px',
              cursor: 'pointer',
            }}
          >
            <span style={{ fontSize: 12, fontWeight: 600, color: pagoView === p.key ? '#fff' : P.tx }}>{p.icon} {p.label}</span>
            <span style={{ fontSize: 11, fontWeight: 700, color: pagoView === p.key ? 'rgba(255,255,255,.9)' : P.sb }}>{fmtS(p.total, cur)}</span>
          </button>
        ))}
      </div>

      {pagoView === 'transferencia' && (
        <div style={{ background: P.cd, border: `1px solid ${P.bd}`, borderRadius: 16, padding: '14px 14px 6px', marginBottom: 12 }}>
          {gastoTransferencia.length === 0 ? (
            <div style={{ fontSize: 12, color: P.sb, textAlign: 'center', padding: '8px 0' }}>
              Sin movimientos por transferencia este mes
            </div>
          ) : (
            gastoTransferencia.map((t, i) => (
              <div key={t.id + '_' + i} onClick={() => onEdit(t)} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '9px 0', borderTop: `1px solid ${P.bd}`, cursor: 'pointer' }}>
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontSize: 13, fontWeight: 600, color: P.tx, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 190 }}>
                    {t.desc || t.sub || t.cat}
                  </div>
                  <div style={{ fontSize: 11, color: P.sb }}>{(t.date || '').slice(8, 10)}/{(t.date || '').slice(5, 7)}</div>
                </div>
                <span style={{ fontSize: 14, fontWeight: 700, color: P.rd, flexShrink: 0 }}>{fmtS(t.amt, cur)}</span>
              </div>
            ))
          )}
        </div>
      )}

      {pagoView === 'tarjeta' && (
        <div style={{ marginBottom: 12 }}>
          {Object.keys(gastoTarjetaPorTarjeta).length === 0 ? (
            <div style={{ background: P.cd, border: `1px solid ${P.bd}`, borderRadius: 16, padding: '14px', fontSize: 12, color: P.sb, textAlign: 'center' }}>
              Sin gasto de tarjeta facturado este mes
            </div>
          ) : (
            Object.entries(gastoTarjetaPorTarjeta).map(([card, { total, items }]) => (
              <div key={card} style={{ background: P.cd, border: `1px solid ${P.bd}`, borderRadius: 16, padding: '14px 14px 6px', marginBottom: 10 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 8 }}>
                  <span style={{ fontSize: 16 }}>💳</span>
                  <span style={{ fontSize: 14, fontWeight: 700, color: P.tx }}>{card}</span>
                  <span style={{ fontSize: 14, fontWeight: 700, color: P.rd, marginLeft: 'auto' }}>{fmtS(total, cur)}</span>
                </div>
                {items.map((t, i) => (
                  <div key={t.id + '_' + i} onClick={() => onEdit(t)} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '9px 0', borderTop: `1px solid ${P.bd}`, cursor: 'pointer' }}>
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontSize: 13, fontWeight: 600, color: P.tx, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 190 }}>
                        {t.desc || t.sub || t.cat}
                      </div>
                      <div style={{ fontSize: 11, color: P.sb }}>
                        {t.kind} · {(t.date || '').slice(8, 10)}/{(t.date || '').slice(5, 7)}
                      </div>
                    </div>
                    <span style={{ fontSize: 14, fontWeight: 700, color: P.rd, flexShrink: 0 }}>{fmtS(t.amt, cur)}</span>
                  </div>
                ))}
              </div>
            ))
          )}
        </div>
      )}

      {!pagoView && (
      <>
      {/* Ingresos */}
      <SectionCard icon="💰" label="Ingresos" total={totalIngresos} color={P.gn} onAgregar={() => onAdd('ingreso')}>
        {Object.keys(ingresosPorMiembro).length > 0 && (
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginBottom: 8 }}>
            {Object.entries(ingresosPorMiembro).map(([who, total]) => (
              <span key={who} onClick={() => onGoFilter && onGoFilter('ingreso', '', undefined, who)} style={{ fontSize: 11, color: P.sb, background: P.bg, borderRadius: 8, padding: '4px 9px', cursor: onGoFilter ? 'pointer' : 'default' }}>
                {who.split(' ')[0]}: <b style={{ color: P.gn }}>{fmtS(total, cur)}</b>
              </span>
            ))}
          </div>
        )}
        {ingresos.length > 0 && (
          <button
            type="button"
            onClick={() => setShowByClient((v) => !v)}
            style={{ background: showByClient ? P.gb : 'transparent', color: showByClient ? P.gn : P.sb, border: `1px solid ${showByClient ? P.gn + '30' : P.bd}`, borderRadius: 8, padding: '4px 10px', fontSize: 11, fontWeight: 600, cursor: 'pointer', marginBottom: 8 }}
          >
            👥 {showByClient ? 'Ver todo' : 'Ver por cliente'}
          </button>
        )}
        {ingresos.length === 0 ? (
          <div style={{ fontSize: 12, color: P.sb, textAlign: 'center', padding: '8px 0' }}>Sin ingresos este mes</div>
        ) : showByClient ? (
          clientesOrdenados.map(([cliente, { total, items }]) => (
            <div key={cliente} style={{ padding: '9px 0', borderTop: `1px solid ${P.bd}` }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <span style={{ fontSize: 13, fontWeight: 600, color: P.tx, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 160 }}>{cliente}</span>
                <span style={{ fontSize: 14, fontWeight: 700, color: P.gn, flexShrink: 0 }}>{fmtS(total, cur)}</span>
              </div>
              {items.length > 1 && (
                <div style={{ fontSize: 10, color: P.sb, marginTop: 2 }}>{items.length} ingresos</div>
              )}
            </div>
          ))
        ) : ingresos.map((t) => (
          <div key={t.id} onClick={() => onEdit(t)} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '9px 0', borderTop: `1px solid ${P.bd}`, cursor: 'pointer' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
              <span style={{ fontSize: 18 }}>📥</span>
              <span style={{ fontSize: 13, fontWeight: 600, color: P.tx, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 160 }}>{t.desc || t.cat}</span>
            </div>
            <span style={{ fontSize: 14, fontWeight: 700, color: P.gn, flexShrink: 0 }}>{fmtS(t.amt, t.cur)}</span>
          </div>
        ))}
      </SectionCard>

      {/* Recurrentes / Suscripciones (mismo layout, distinta fuente de datos) */}
      {[
        { key: 'rec', icon: '🔁', label: 'Recurrentes', items: recList, total: totalRecurrentes, removeLabel: 'de los recurrentes' },
        { key: 'susc', icon: '📲', label: 'Suscripciones', items: suscripciones, total: totalSusc, removeLabel: 'de las suscripciones' },
      ].map(({ key, icon, label, items, total, removeLabel }) => (
        items.length > 0 && (
          <div key={key} style={{ background: P.cd, border: `1px solid ${P.bd}`, borderRadius: 16, padding: '14px 14px 6px', marginBottom: 12 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 }}>
              <div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <span style={{ fontSize: 16 }}>{icon}</span>
                  <span style={{ fontSize: 15, fontWeight: 700, color: P.tx }}>{label}</span>
                </div>
                <div style={{ fontSize: 16, fontWeight: 700, color: P.rd, marginTop: 2 }}>{fmtS(total)}</div>
              </div>
            </div>
            {items.map((t) => {
              const done = doneThisMonth(t.serieId);
              const due = t.dueDay || (t.date ? Number(String(t.date).slice(8, 10)) : null);
              const dueInfo = (() => {
                if (!due) return null;
                const fecha = `${due}/${monthNum}`;
                if (done) {
                  const pd = paidDateThisMonth(t.serieId);
                  return { text: pd ? `✓ Pagado el ${pd.slice(8, 10)}/${pd.slice(5, 7)}` : '✓ Pagado', color: P.gn, bg: P.gb };
                }
                const diff = due - todayD;
                if (diff < 0) return { text: `⚠️ Venció ${fecha}`, color: P.rd, bg: P.rb };
                if (diff === 0) return { text: '📅 Vence hoy', color: P.rd, bg: P.rb };
                if (diff <= 3) return { text: `📅 Vence en ${diff}d · ${fecha}`, color: P.am, bg: P.am + '22' };
                return { text: `📅 Vence ${fecha}`, color: P.sb, bg: P.c2 };
              })();
              const pctIncome = totIn > 0 ? ((t.cur === 'USD' ? t.amt * ((usdRates?.venta) || 1200) : t.amt) / totIn * 100).toFixed(0) : null;
              return (
                <div key={t.serieId} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 0', borderTop: `1px solid ${P.bd}`, opacity: t.paused ? 0.5 : 1 }}>
                  <button
                    onClick={() => { if (t.paused) return; done ? onUnregister(t) : onRegister(t); }}
                    title={done ? 'Tocá para destildar (quitar el pago de este mes)' : 'Marcar como pagado este mes'}
                    style={{ width: 24, height: 24, borderRadius: '50%', flexShrink: 0, border: `2px solid ${done ? P.gn : P.bd}`, background: done ? P.gn : 'transparent', cursor: t.paused ? 'default' : 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#fff', fontSize: 13, fontWeight: 700 }}
                  >
                    {done ? '✓' : ''}
                  </button>
                  <div
                    onClick={() => {
                      if (!done) {
                        notify('Tildá el círculo primero para cargar este mes; recién ahí podés editar el monto sin tocar meses anteriores.', 'info');
                        return;
                      }
                      onEdit(t);
                    }}
                    style={{ flex: 1, minWidth: 0, cursor: 'pointer' }}
                    title={done ? 'Tocá para editar (monto, día, etc.)' : 'Tildá primero para poder editar este mes'}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      <span style={{ fontSize: 13, fontWeight: 600, color: done ? P.sb : P.tx, textDecoration: done ? 'line-through' : 'none', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 140 }}>
                        {t.paused ? '⏸ ' : ''}{t.desc || t.sub || t.cat}
                      </span>
                      {pctIncome && (
                        <span style={{ fontSize: 10, color: P.sb, background: P.bd, borderRadius: 6, padding: '1px 5px', flexShrink: 0 }}>{pctIncome}%</span>
                      )}
                    </div>
                    <div style={{ fontSize: 11, color: P.sb, marginTop: 2, display: 'flex', gap: 8, alignItems: 'center' }}>
                      <span style={{ fontWeight: 500, color: done ? P.sb : P.tx }}>{fmtS(t.amt, t.cur)}</span>
                      {!t.paused && dueInfo && <span style={{ color: dueInfo.color, fontWeight: 600, fontSize: 10, background: dueInfo.bg, borderRadius: 6, padding: '2px 7px' }}>{dueInfo.text}</span>}
                    </div>
                    {done && !t.paused && onMovePrev && (
                      <span
                        onClick={(e) => {
                          e.stopPropagation();
                          if (window.confirm(`¿Este pago de "${t.desc || t.sub || t.cat}" era de ${prevMonthName}? Lo pasamos a ${prevMonthName} y este mes queda pendiente.`)) onMovePrev(t);
                        }}
                        style={{ display: 'inline-block', fontSize: 10, fontWeight: 600, color: P.ac, marginTop: 4, cursor: 'pointer', textDecoration: 'underline' }}
                      >
                        Era de {prevMonthName}
                      </span>
                    )}
                    {(unpaidBySerie[t.serieId] || []).length > 0 && (
                      <div style={{ fontSize: 10, fontWeight: 600, color: P.rd, marginTop: 3 }}>
                        ⚠️ Sin pagar: {unpaidBySerie[t.serieId].map((k) => mkLabel(k)).join(', ')}
                      </div>
                    )}
                  </div>
                  <div style={{ display: 'flex', gap: 4, flexShrink: 0 }}>
                    <button onClick={() => onPauseSerie(t.serieId, !t.paused)} style={{ background: 'transparent', color: P.sb, border: 'none', padding: '4px 6px', fontSize: 14, cursor: 'pointer' }}>
                      {t.paused ? '▶' : '⏸'}
                    </button>
                    <button onClick={() => { if (window.confirm(`¿Sacar "${t.desc || t.sub || t.cat}" ${removeLabel}?`)) onRemoveSerie(t.serieId); }} style={{ background: 'transparent', color: P.sb, border: 'none', padding: '4px 6px', fontSize: 16, cursor: 'pointer' }}>×</button>
                  </div>
                </div>
              );
            })}
            <div style={{ fontSize: 10, color: P.sb, textAlign: 'center', padding: '8px 0 4px' }}>Tocá para editar</div>
          </div>
        )
      ))}

      {/* Cuotas del mes que viene */}
      {cuotasProximoMes.length > 0 && (
        <div style={{ background: `${P.am}12`, border: `1px solid ${P.am}30`, borderRadius: 16, padding: '14px 14px', marginBottom: 12, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ fontSize: 18 }}>📅</span>
            <span style={{ fontSize: 13, color: P.tx }}>
              El mes que viene tenés <b>{cuotasProximoMes.length}</b> cuota{cuotasProximoMes.length === 1 ? '' : 's'}
            </span>
          </div>
          <span style={{ fontSize: 15, fontWeight: 800, color: P.am }}>{fmtS(totalCuotasProximoMes, cur)}</span>
        </div>
      )}
      </>
      )}
    </div>
  );
}

/* ── HOME ── */
function HomeTab({
  mob,
  cur,
  totIn,
  totOut,
  totSav,
  bal,
  byCat,
  mtx,
  carry = 0,
  budgets,
  onEdit,
  customCats,
  isGroup,
  activeTx = [],
  month,
  onRegister,
  onUnregister,
  cards = [],
  favorites = [],
  onUseFav,
  onRemoveFav,
  pendingTx = [],
  onMarkPaid,
  onRemoveSerie,
  onPauseSerie,
  onAdd,
  onSeeAll,
  onSeeCats,
  onGoFilter,
  tripMonth = [],
  onGoTrips,
  onSkipService,
}) {
  // Vencimientos de servicios: meses impagos + lo que falta pagar este mes
  const [showAllDues, setShowAllDues] = useState(false);
  // Fila del mes en curso cuyo "Pagado" está preguntando de qué mes es
  const [askMonth, setAskMonth] = useState(null);
  const dueRows = useMemo(() => {
    const today = td();
    const todayKey = mk(today);
    const todayDay = Number(today.slice(8, 10));
    const rows = [];
    serviceDues(activeTx, today).forEach(({ tpl, due, unpaid, paidNow }) => {
      unpaid.forEach((k) => rows.push({ tpl, k, due, overdue: true, sort: `${k}-${String(due).padStart(2, '0')}` }));
      if (!paidNow && due >= todayDay) {
        // ¿El mes anterior quedó sin pago? Entonces "Pagado" pregunta de qué mes es
        const pk = prevMk(todayKey);
        const prevOpen = !activeTx.some((t) => t.serieId === tpl.serieId && mk(t.date) === pk && !t.pending) &&
          !(tpl.skipMonths || []).includes(pk) && activeTx.some((t) => t.serieId === tpl.serieId && mk(t.date) <= pk);
        rows.push({ tpl, k: todayKey, due, overdue: false, prevOpen, days: due - todayDay, sort: `${todayKey}-${String(due).padStart(2, '0')}` });
      }
    });
    return rows.sort((a, b) => (a.overdue === b.overdue ? a.sort.localeCompare(b.sort) : a.overdue ? -1 : 1));
  }, [activeTx]);
  const overdueCount = dueRows.filter((r) => r.overdue).length;
  const maxC = byCat.length ? byCat[0][1] : 1;
  const isDark = P.bg === P_DARK.bg;
  const catColor = (name) => {
    const map = {
      'Alimentación': { c: '#E07840', bg: isDark ? 'rgba(224,120,64,.15)' : '#FFF0E8' },
      'Vivienda': { c: '#3A7BD5', bg: isDark ? 'rgba(58,123,213,.15)' : '#EAF0FF' },
      'Transporte': { c: P.gn, bg: isDark ? 'rgba(46,196,160,.12)' : '#E6F5F0' },
      'Bienestar': { c: P.gn, bg: isDark ? 'rgba(46,196,160,.08)' : '#EAF8F5' },
      'Entretenimiento': { c: '#8B5CF6', bg: isDark ? 'rgba(139,92,246,.15)' : '#F0EEFF' },
      'Compras': { c: '#D4678A', bg: isDark ? 'rgba(212,103,138,.15)' : '#FFF0F5' },
      'Obligaciones': { c: P.rd, bg: isDark ? 'rgba(232,113,94,.12)' : P.rb },
      'Tarjetas': { c: '#C9B89A', bg: isDark ? 'rgba(201,184,154,.1)' : '#FFF8E6' },
      'Negocio': { c: '#2B8A9E', bg: isDark ? 'rgba(43,138,158,.15)' : '#E6F4F7' },
    };
    return map[name] || { c: pal[Math.abs(name?.length || 0) % pal.length], bg: P.c2 };
  };
  const catIcon = (name) => (getCats('gasto', customCats).find((c) => c.n === name) || {}).i || '🏷️';
  const [hoverMonth, setHoverMonth] = useState(null);
  const [usdRates, setUsdRates] = useState(null);
  const [showDiarios, setShowDiarios] = useState(false);
  useEffect(() => {
    fetch('https://api.bluelytics.com.ar/v2/latest')
      .then((r) => r.json())
      .then((d) => setUsdRates({ compra: Math.round(d.oficial?.value_buy), venta: Math.round(d.oficial?.value_sell) }))
      .catch(() => {});
  }, []);
  const todayStr = (() => {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  })();
  // Proyección "te queda este mes" (solo si estás viendo el mes actual)
  const isCurrentMonth = month === todayStr.slice(0, 7);
  const daysInMonth = new Date(
    Number((month || todayStr).slice(0, 4)),
    Number((month || todayStr).slice(5, 7)),
    0
  ).getDate();
  const daysLeft = isCurrentMonth
    ? daysInMonth - Number(todayStr.slice(8, 10)) + 1
    : 0;
  const perDay = daysLeft > 0 && bal > 0 ? bal / daysLeft : 0;
  const hasBudgets = Object.keys(budgets || {}).length > 0;

  const [expandedCat, setExpandedCat] = useState(null);
  const [showAllCats, setShowAllCats] = useState(false);
  const [showPending, setShowPending] = useState(false);

  // Serie mensual (6 meses terminando en el mes visto)
  const months6 = (() => {
    const [y, m] = month.split('-').map(Number);
    const arr = [];
    for (let i = 5; i >= 0; i--) {
      let yy = y;
      let mm = m - i;
      while (mm <= 0) {
        mm += 12;
        yy -= 1;
      }
      arr.push(`${yy}-${String(mm).padStart(2, '0')}`);
    }
    return arr;
  })();
  const monthly = months6.map((mkey) => {
    const items = chargesForMonth(activeTx, mkey, cards, true).filter(
      (t) => t.cur === cur && !t.pending
    );
    return {
      key: mkey,
      label: MOF[Number(mkey.slice(5, 7)) - 1].slice(0, 3),
      cur: mkey === month,
      in: items
        .filter((t) => t.type === 'ingreso')
        .reduce((s, t) => s + t.amt, 0),
      out: items
        .filter((t) => t.type === 'gasto')
        .reduce((s, t) => s + t.amt, 0),
      sav: items
        .filter((t) => t.type === 'ahorro')
        .reduce((s, t) => s + t.amt, 0),
    };
  });
  const maxMonthly = Math.max(
    1,
    ...monthly.map((m) => Math.max(m.in, m.out, m.sav))
  );

  // Segmentos de categoría (gastos del mes)
  const catSegments = byCat.map(([cat, amt], i) => ({
    cat,
    value: amt,
    color: CHART_COLORS[i % CHART_COLORS.length],
  }));
  const totCat = catSegments.reduce((s, x) => s + x.value, 0) || 1;
  const subsOf = (cat) => {
    const m = {};
    mtx
      .filter((t) => t.type === 'gasto' && !t.pending && t.cat === cat && !isTripTx(t))
      .forEach((t) => {
        const k = t.sub || 'Sin subcategoría';
        m[k] = (m[k] || 0) + t.amt;
      });
    return Object.entries(m).sort((a, b) => b[1] - a[1]);
  };

  // Presupuestos (gastado vs límite)
  const budgetRows = Object.entries(budgets || {})
    .map(([cat, pct]) => {
      const spent = (byCat.find(([c]) => c === cat) || [null, 0])[1];
      const lim = totIn * (pct / 100);
      return { cat, spent, lim, pct: lim > 0 ? (spent / lim) * 100 : 0 };
    })
    .filter((r) => r.lim > 0)
    .sort((a, b) => b.pct - a.pct);

  // Tarjetas: cuánto pagás de cada una este mes (suma de cuotas/consumos)
  const byCard = {};
  mtx
    .filter((t) => t.pay === 'credito' && (t.card || t.cardNet) && !t.pending)
    .forEach((t) => {
      const key = [t.cardNet, t.card].filter(Boolean).join(' · ') || 'Tarjeta';
      if (!byCard[key]) byCard[key] = { total: 0, due: null };
      byCard[key].total += t.amt;
      if (t.cardDue) byCard[key].due = t.cardDue;
    });
  const cardRows = Object.entries(byCard).sort(
    (a, b) => b[1].total - a[1].total
  );
  // Próximo vencimiento a partir de un día del mes
  const dueInfo = (day) => {
    if (!day) return null;
    const now = new Date();
    let m = now.getMonth();
    let y = now.getFullYear();
    if (day < now.getDate()) m += 1;
    const dd = new Date(y, m, day);
    const days = Math.round((dd - now) / 86400000);
    return { day, days };
  };

  // Dólares: comprados (cambios) − gastados (gastos en USD) = lo que tenés
  const usdBuys = activeTx.filter((t) => t.usd > 0);
  const usdBought = usdBuys.reduce((s, t) => s + t.usd, 0);
  const usdInvested = usdBuys.reduce((s, t) => s + (t.amt || 0), 0);
  const usdSpent = activeTx
    .filter((t) => t.type === 'gasto' && t.cur === 'USD')
    .reduce((s, t) => s + t.amt, 0);
  const usdHeld = usdBought - usdSpent;
  const usdAvgRate = usdBought > 0 ? usdInvested / usdBought : 0;
  // Resumen por persona (solo grupo)
  const byMember = {};
  if (isGroup) {
    mtx.filter((t) => !t.pending).forEach((t) => {
      const who = t.member || t.createdByName || '—';
      if (!byMember[who]) byMember[who] = { ingreso: 0, gasto: 0, ahorro: 0 };
      byMember[who][t.type] = (byMember[who][t.type] || 0) + t.amt;
    });
  }
  const memberRows = Object.entries(byMember).sort(
    (a, b) => b[1].gasto + b[1].ingreso - (a[1].gasto + a[1].ingreso)
  );
  // Distribución del ingreso (cómo se reparte el ingreso del mes)
  const isSuscHome = (t) => {
    const s = (v) => (v || '').toLowerCase();
    return t.susc === true || s(t.cat).includes('suscripci') || s(t.sub).includes('suscripci');
  };
  const distSegments = (() => {
    if (totIn <= 0) return [];
    const gastos = mtx.filter((t) => t.type === 'gasto' && !t.pending);
    const suscAmt = gastos.filter((t) => isSuscHome(t)).reduce((s, t) => s + t.amt, 0);
    const recAmt = gastos.filter((t) => t.recurring && !isSuscHome(t)).reduce((s, t) => s + t.amt, 0);
    const cuotaAmt = gastos.filter((t) => !t.recurring && !isSuscHome(t) && t.pay === 'credito' && t.cuotas > 1).reduce((s, t) => s + t.amt, 0);
    const otherAmt = gastos.filter((t) => !t.recurring && !isSuscHome(t) && !(t.pay === 'credito' && t.cuotas > 1)).reduce((s, t) => s + t.amt, 0);
    const savAmt = mtx.filter((t) => t.type === 'ahorro').reduce((s, t) => s + t.amt, 0);
    return [
      { label: 'Recurrentes', value: recAmt, color: P.am },
      { label: 'Cuotas', value: cuotaAmt, color: '#8B6CF6' },
      { label: 'Suscripciones', value: suscAmt, color: '#3A7BD5' },
      { label: 'Ahorro', value: savAmt, color: P.ac },
      { label: 'Gastos diarios', value: otherAmt, color: P.rd },
    ].filter((s) => s.value > 0);
  })();

  const alerts = [];
  byCat.forEach(([cat, amt]) => {
    const p = budgets[cat];
    if (p) {
      const lim = totIn * (p / 100);
      if (amt >= lim * 0.8)
        alerts.push({ cat, amt, lim, pct: p, over: amt >= lim });
    }
  });

  return (
    <div
      style={{ display: 'flex', flexDirection: 'column', gap: mob ? 10 : 14 }}
    >
      {alerts.map((a) => (
        <div
          key={a.cat}
          style={{
            background: a.over ? P.rb : P.amb,
            border: `1px solid ${a.over ? P.rd : P.am}18`,
            borderRadius: 12,
            padding: '8px 12px',
            fontSize: 11,
          }}
        >
          {a.over ? '🚨' : '⚠️'} <b>{a.cat}</b> ({a.pct}%):{' '}
          {a.over
            ? `superaste ${fmt(a.lim, cur)}`
            : `al ${Math.round((a.amt / a.lim) * 100)}%`}
        </div>
      ))}
      {/* ── HÉROE: balance del mes (order:-1 = primero) ── */}
      <Box
        style={{
          background: P.bal,
          padding: mob ? 20 : 22,
          order: -1,
        }}
      >
        <div style={{ fontSize: 11, fontWeight: 500, color: 'rgba(255,255,255,.5)', textTransform: 'uppercase', letterSpacing: 0.7, marginBottom: 4 }}>
          Balance de {MOF[Number(month.slice(5, 7)) - 1]}
        </div>
        <div
          style={{
            fontSize: bigNumSize(fmt(bal, cur), mob),
            fontWeight: 800,
            color: bal < 0 ? P.rd : '#fff',
            lineHeight: 1.05,
            fontVariantNumeric: 'tabular-nums',
            whiteSpace: 'nowrap',
            overflow: 'hidden',
          }}
        >
          {fmt(bal, cur)}
        </div>
        <div style={{ fontSize: 12, color: 'rgba(255,255,255,.55)', marginTop: 3 }}>
          {bal >= 0
            ? 'Disponible este mes'
            : totOut > totIn
            ? 'Este mes gastaste más de lo que ingresó'
            : 'Ahorraste más de lo que te sobraba este mes'}
        </div>

        {carry !== 0 && (
          <div style={{ display: 'flex', gap: 20, marginTop: 10, paddingTop: 10, borderTop: '1px solid rgba(255,255,255,.12)' }}>
            <div>
              <div style={{ fontSize: 10, fontWeight: 500, color: 'rgba(255,255,255,.45)', textTransform: 'uppercase', letterSpacing: 0.4 }}>Saldo mes anterior</div>
              <div style={{ fontSize: 14, fontWeight: 700, color: carry >= 0 ? P.gn : P.rd }}>{fmtS(carry, cur)}</div>
            </div>
            <div>
              <div style={{ fontSize: 10, fontWeight: 500, color: 'rgba(255,255,255,.45)', textTransform: 'uppercase', letterSpacing: 0.4 }}>Total acumulado</div>
              <div style={{ fontSize: 14, fontWeight: 700, color: bal + carry >= 0 ? P.gn : P.rd }}>{fmtS(bal + carry, cur)}</div>
            </div>
          </div>
        )}

        {isGroup && memberRows.length > 0 && (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, marginTop: 6 }}>
            {memberRows.map(([who, m]) => {
              const q = m.ingreso - m.gasto - m.ahorro;
              return (
                <span key={who} onClick={() => onGoFilter && onGoFilter('gasto', '', undefined, who)} style={{ fontSize: 11, color: 'rgba(255,255,255,.55)', cursor: onGoFilter ? 'pointer' : 'default', textDecoration: onGoFilter ? 'underline' : 'none', textUnderlineOffset: 3 }}>
                  {who.split(' ')[0]}: <b style={{ color: q >= 0 ? P.gn : P.rd }}>{fmtS(q, cur)}</b>
                </span>
              );
            })}
          </div>
        )}

        <div
          style={{
            display: 'flex',
            gap: 8,
            marginTop: 14,
            borderTop: '1px solid rgba(255,255,255,.12)',
            paddingTop: 14,
          }}
        >
          {[
            ['Ingresos', totIn, P.gn, 'ingreso'],
            ['Gastos', totOut, P.rd, 'gasto'],
            ['Ahorro', totSav, 'rgba(255,255,255,.9)', 'ahorro'],
          ].map(([l, v, c, ftype], i) => (
            <Fragment key={l}>
              {i > 0 && <div style={{ width: 1, background: 'rgba(255,255,255,.12)', flexShrink: 0 }} />}
              <div
                onClick={() => onGoFilter && onGoFilter(ftype)}
                style={{ flex: 1, minWidth: 0, paddingLeft: i > 0 ? 14 : 0, cursor: onGoFilter ? 'pointer' : 'default' }}
              >
              <div
                style={{
                  fontSize: 11,
                  color: 'rgba(255,255,255,.45)',
                  fontWeight: 500,
                }}
              >
                {l}
              </div>
              <div
                style={{
                  fontSize: smallNumSize(fmtS(v, cur), mob),
                  fontWeight: 700,
                  color: c,
                  fontVariantNumeric: 'tabular-nums',
                  whiteSpace: 'nowrap',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                }}
              >
                {fmtS(v, cur)}
              </div>
              </div>
            </Fragment>
          ))}
        </div>

        {isCurrentMonth && bal > 0 && daysLeft > 0 && (
          <div
            style={{
              marginTop: 12,
              background: 'rgba(255,255,255,.1)',
              borderRadius: 12,
              padding: '10px 12px',
              fontSize: 12,
              color: '#fff',
            }}
          >
            🔔 Te quedan <b>{fmtS(bal, cur)}</b> para {daysLeft} día
            {daysLeft === 1 ? '' : 's'} · ~{fmtS(perDay, cur)}/día
          </div>
        )}

        {hasBudgets && (() => {
          const pctGastado = totIn > 0 ? (totOut / totIn) * 100 : 0;
          const over = pctGastado > 50;
          return (
            <div style={{ marginTop: 12 }}>
              <div style={{ height: 7, borderRadius: 4, background: 'rgba(255,255,255,.15)' }}>
                <div style={{ height: '100%', borderRadius: 4, width: `${Math.min(100, pctGastado)}%`, background: over ? P.rd : P.gn, transition: 'width .4s ease' }} />
              </div>
              <div style={{ fontSize: 11, color: over ? P.rd : 'rgba(255,255,255,.55)', fontWeight: over ? 700 : 400, marginTop: 5 }}>
                Gastaste el {Math.round(pctGastado)}%
                de lo que ingresó
              </div>
            </div>
          );
        })()}

      </Box>

      {/* Vencimientos de servicios (recurrentes) con los períodos sin pagar */}
      {dueRows.length > 0 && (
        <Box>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 }}>
            <span style={{ fontSize: 15, fontWeight: 700, color: P.tx }}>📅 Vencimientos</span>
            {overdueCount > 0 && (
              <span style={{ fontSize: 11, fontWeight: 700, color: P.rd, background: P.rb, borderRadius: 8, padding: '3px 8px' }}>
                ⚠️ {overdueCount} sin pagar
              </span>
            )}
          </div>
          <div style={{ display: 'flex', flexDirection: 'column' }}>
            {(showAllDues ? dueRows : dueRows.slice(0, 6)).map((r) => {
              const name = r.tpl.desc || r.tpl.sub || r.tpl.cat;
              const fecha = `${String(r.due).padStart(2, '0')}/${r.k.slice(5, 7)}`;
              const badge = r.overdue
                ? { text: `Sin pagar · ${mkLabel(r.k)} (venció ${fecha})`, color: P.rd, bg: P.rb }
                : r.days === 0
                ? { text: 'Vence hoy', color: P.rd, bg: P.rb }
                : r.days <= 3
                ? { text: `Vence en ${r.days}d · ${fecha}`, color: P.am, bg: P.am + '22' }
                : { text: `Vence ${fecha}`, color: P.sb, bg: P.c2 };
              return (
                <div key={r.tpl.serieId + r.k} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '9px 0', borderTop: `1px solid ${P.bd}` }}>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: 13, fontWeight: 600, color: P.tx, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{name}</div>
                    <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginTop: 3, flexWrap: 'wrap' }}>
                      <span style={{ fontSize: 10, fontWeight: 600, color: badge.color, background: badge.bg, borderRadius: 6, padding: '2px 7px' }}>{badge.text}</span>
                      <span style={{ fontSize: 11, color: P.sb }}>{fmtS(r.tpl.amt, r.tpl.cur)}</span>
                    </div>
                  </div>
                  {r.overdue && onSkipService && (
                    <button
                      type="button"
                      onClick={() => { if (window.confirm(`¿No correspondía pagar "${name}" en ${mkLabel(r.k)}? Deja de figurar como impago.`)) onSkipService(r.tpl, r.k); }}
                      title="No correspondía pagarlo ese mes"
                      style={{ background: 'transparent', border: `1px solid ${P.bd}`, color: P.sb, borderRadius: 9, padding: '6px 8px', fontSize: 11, cursor: 'pointer', flexShrink: 0 }}
                    >
                      No correspondía
                    </button>
                  )}
                  {onRegister && askMonth === r.tpl.serieId + r.k ? (
                    <div style={{ display: 'flex', gap: 4, flexShrink: 0, alignItems: 'center' }}>
                      <span style={{ fontSize: 10, color: P.sb }}>¿De qué mes?</span>
                      {[prevMk(r.k), r.k].map((k) => (
                        <button
                          key={k}
                          type="button"
                          onClick={() => { setAskMonth(null); onRegister(r.tpl, k); }}
                          style={{ background: P.gn, border: 'none', color: '#fff', borderRadius: 9, padding: '6px 8px', fontSize: 11, fontWeight: 700, cursor: 'pointer' }}
                        >
                          {mkLabel(k)}
                        </button>
                      ))}
                    </div>
                  ) : onRegister && (
                    <button
                      type="button"
                      onClick={() => (!r.overdue && r.prevOpen ? setAskMonth(r.tpl.serieId + r.k) : onRegister(r.tpl, r.k))}
                      title={`Marcar ${mkLabel(r.k)} como pagado`}
                      style={{ background: r.overdue ? P.rd : P.gn, border: 'none', color: '#fff', borderRadius: 9, padding: '6px 10px', fontSize: 11, fontWeight: 700, cursor: 'pointer', flexShrink: 0 }}
                    >
                      Pagado
                    </button>
                  )}
                </div>
              );
            })}
          </div>
          {dueRows.length > 6 && (
            <div onClick={() => setShowAllDues((v) => !v)} style={{ fontSize: 12, fontWeight: 600, color: P.ac, cursor: 'pointer', textAlign: 'center', paddingTop: 8 }}>
              {showAllDues ? 'Ver menos' : `Ver todos (${dueRows.length})`}
            </div>
          )}
          <div style={{ fontSize: 10, color: P.sb, marginTop: 8 }}>
            "Pagado" lo carga en el mes que corresponde con el monto de siempre; si cambió, editalo en Movimientos.
          </div>
        </Box>
      )}

      {/* Por categoría */}
      {byCat.length > 0 && (() => {
        const totCatAll = byCat.reduce((s, [, a]) => s + a, 0) || 1;
        return (
          <Box>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 14 }}>
              <span style={{ fontSize: 15, fontWeight: 700, color: P.tx }}>Por categoría</span>
              {byCat.length > 5 && (
                <span onClick={() => setShowAllCats((v) => !v)} style={{ fontSize: 12, fontWeight: 600, color: P.ac, cursor: 'pointer' }}>{showAllCats ? 'Ver menos' : `Ver todas (${byCat.length})`}</span>
              )}
              {!byCat.length && onSeeCats && (
                <span onClick={onSeeCats} style={{ fontSize: 12, fontWeight: 600, color: P.ac, cursor: 'pointer' }}>Ver todo →</span>
              )}
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
              {(showAllCats ? byCat : byCat.slice(0, 5)).map(([catName, amt]) => {
                const { c, bg } = catColor(catName);
                const pct = Math.round((amt / totCatAll) * 100);
                const open = expandedCat === catName;
                const subs = open ? subsOf(catName) : [];
                return (
                  <div key={catName}>
                    <div onClick={() => setExpandedCat(open ? null : catName)} style={{ display: 'flex', alignItems: 'center', gap: 12, cursor: 'pointer' }}>
                      <div style={{ width: 40, height: 40, borderRadius: 13, background: bg, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 18, flexShrink: 0 }}>
                        {catIcon(catName)}
                      </div>
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 6 }}>
                          <span style={{ fontSize: 13, fontWeight: 600, color: P.tx, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{catName} <span style={{ color: P.sb, fontSize: 10 }}>{open ? '▲' : '▼'}</span></span>
                          <span style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0, marginLeft: 8 }}>
                            <span style={{ fontSize: 13, fontWeight: 700, color: P.tx }}>{fmtS(amt, cur)}</span>
                            {onGoFilter && (
                              <span
                                onClick={(e) => { e.stopPropagation(); onGoFilter('gasto', catName); }}
                                title="Ver movimientos de esta categoría"
                                style={{ fontSize: 12, color: P.ac, cursor: 'pointer' }}
                              >
                                →
                              </span>
                            )}
                          </span>
                        </div>
                        <div style={{ height: 7, borderRadius: 4, background: isDark ? 'rgba(255,255,255,.08)' : '#EDE9E2', overflow: 'hidden' }}>
                          <div style={{ width: `${pct}%`, height: '100%', background: c, borderRadius: 4, transition: 'width .4s ease' }} />
                        </div>
                      </div>
                    </div>
                    {open && (
                      <div style={{ paddingLeft: 52, marginTop: 8, display: 'flex', flexDirection: 'column', gap: 5 }}>
                        {subs.map(([sub, sAmt]) => (
                          <div
                            key={sub}
                            onClick={() => onGoFilter && onGoFilter('gasto', `${catName} · ${sub}`)}
                            style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, color: P.sb, cursor: onGoFilter ? 'pointer' : 'default' }}
                          >
                            <span>{sub}</span>
                            <span>{fmtS(sAmt, cur)}</span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </Box>
        );
      })()}

      {/* Viajes: aparte de las categorías de la vida diaria */}
      {tripMonth.length > 0 && (
        <Box>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 }}>
            <span style={{ fontSize: 15, fontWeight: 700, color: P.tx }}>✈️ Viajes</span>
            {onGoTrips && (
              <span onClick={onGoTrips} style={{ fontSize: 12, fontWeight: 600, color: P.ac, cursor: 'pointer' }}>Ver viajes →</span>
            )}
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {tripMonth.map(([name, amt]) => (
              <div key={name} style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13, color: P.tx }}>
                <span>{name}</span>
                <b>{fmtS(amt, cur)}</b>
              </div>
            ))}
          </div>
          <div style={{ fontSize: 10, color: P.sb, marginTop: 8 }}>
            No se suman a las categorías de arriba. Sí cuentan en el balance, salvo lo que pagaste con ahorros.
          </div>
        </Box>
      )}

      {/* ── DIARIOS: gastos del mes agrupados por día ── */}
      {showDiarios && (() => {
        const gastosMes = activeTx
          .filter((t) => t.type !== 'ingreso' && t.type !== 'ahorro' && t.type !== 'cambio')
          .sort((a, b) => String(b.date).localeCompare(String(a.date)));
        const byDay = {};
        gastosMes.forEach((t) => {
          const d = String(t.date).slice(0, 10);
          if (!byDay[d]) byDay[d] = [];
          byDay[d].push(t);
        });
        const days = Object.keys(byDay).sort((a, b) => b.localeCompare(a));
        const totalMes = gastosMes.reduce((s, t) => s + Number(t.amt || 0), 0);
        const diasConGasto = days.length;
        const promDia = diasConGasto > 0 ? totalMes / diasConGasto : 0;
        return (
          <Box>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 12 }}>
              <Lbl style={{ margin: 0 }}>📅 Diarios</Lbl>
              <button onClick={() => setShowDiarios(false)} style={{ background: 'none', border: 'none', color: P.sb, cursor: 'pointer', fontSize: 13 }}>✕</button>
            </div>
            <div style={{ display: 'flex', gap: 0, marginBottom: 14 }}>
              <div style={{ flex: 1, textAlign: 'center' }}>
                <div style={{ fontSize: 18, fontWeight: 700, color: P.rd, fontVariantNumeric: 'tabular-nums' }}>{fmtS(totalMes, cur)}</div>
                <div style={{ fontSize: 10, color: P.sb, marginTop: 2 }}>Este mes</div>
              </div>
              <div style={{ flex: 1, textAlign: 'center' }}>
                <div style={{ fontSize: 18, fontWeight: 700, color: P.tx, fontVariantNumeric: 'tabular-nums' }}>{fmtS(promDia, cur)}</div>
                <div style={{ fontSize: 10, color: P.sb, marginTop: 2 }}>Promedio / día</div>
              </div>
            </div>
            {days.length === 0 ? (
              <div style={{ textAlign: 'center', color: P.sb, fontSize: 13, padding: '12px 0' }}>Sin gastos este mes</div>
            ) : days.map((d) => {
              const dayTotal = byDay[d].reduce((s, t) => s + Number(t.amt || 0), 0);
              const fecha = new Date(d + 'T00:00:00').toLocaleDateString('es-AR', { weekday: 'short', day: 'numeric', month: 'short' });
              return (
                <div key={d} style={{ marginBottom: 10 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 6 }}>
                    <span style={{ fontSize: 11, fontWeight: 600, color: P.sb, textTransform: 'capitalize' }}>{fecha}</span>
                    <span style={{ fontSize: 11, fontWeight: 700, color: P.rd }}>{fmtS(dayTotal, cur)}</span>
                  </div>
                  {byDay[d].map((t) => {
                    const cd = getCats(t.type, customCats).find((c) => c.n === t.cat);
                    return (
                      <div
                        key={t.id}
                        onClick={() => onEdit(t)}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: 10,
                          background: P.cd,
                          border: `1px solid ${P.bd}`,
                          borderRadius: 12,
                          padding: '9px 12px',
                          marginBottom: 6,
                          cursor: 'pointer',
                        }}
                      >
                        <div style={{ width: 32, height: 32, borderRadius: 9, background: P.rb, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 15, flexShrink: 0 }}>
                          {cd?.i || '📌'}
                        </div>
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div style={{ fontSize: 13, fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {t.desc || t.sub || t.cat}
                          </div>
                          <div style={{ fontSize: 10, color: P.sb }}>{t.cat}</div>
                        </div>
                        <span style={{ fontSize: 13, fontWeight: 700, color: P.rd, flexShrink: 0 }}>−{fmtS(t.amt, cur)}</span>
                      </div>
                    );
                  })}
                </div>
              );
            })}
          </Box>
        );
      })()}

      {/* Distribución del ingreso */}
      {distSegments.length > 0 && (
        <Box>
          <Lbl>Distribución del ingreso</Lbl>
          <div style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
            <div style={{ position: 'relative', flexShrink: 0 }}>
              <Donut segments={distSegments} size={mob ? 118 : 136} stroke={18} />
              <div
                style={{
                  position: 'absolute',
                  inset: 0,
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 1,
                }}
              >
                <span style={{ fontSize: 9, color: P.sb, textTransform: 'uppercase', letterSpacing: 0.4 }}>Ingresos</span>
                <span style={{ fontSize: mob ? 11 : 12, fontWeight: 700, color: P.gn, fontVariantNumeric: 'tabular-nums' }}>
                  {fmtS(totIn, cur)}
                </span>
              </div>
            </div>
            <div style={{ flex: 1, minWidth: 0 }}>
              {distSegments.map((s) => (
                <div
                  key={s.label}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 7,
                    padding: '4px 0',
                    borderBottom: `1px solid ${P.bd}`,
                  }}
                >
                  <span
                    style={{
                      width: 8,
                      height: 8,
                      borderRadius: 2,
                      background: s.color,
                      flexShrink: 0,
                    }}
                  />
                  <span style={{ flex: 1, fontSize: 11, color: P.tx, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {s.label}
                  </span>
                  <span style={{ fontSize: 11, color: P.sb, fontWeight: 500 }}>
                    {Math.round((s.value / totIn) * 100)}%
                  </span>
                  <span style={{ fontSize: 11, fontWeight: 700, color: P.tx, fontVariantNumeric: 'tabular-nums', minWidth: 60, textAlign: 'right' }}>
                    {fmtS(s.value, cur)}
                  </span>
                </div>
              ))}
            </div>
          </div>
        </Box>
      )}

      {/* Dólar Oficial */}
      {usdRates && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 10,
            background: P.cd,
            border: `1px solid ${P.bd}`,
            borderRadius: 12,
            padding: '10px 14px',
          }}
        >
          <span style={{ fontSize: 18 }}>💵</span>
          <span style={{ fontSize: 13, fontWeight: 600, color: P.tx }}>Dólar Oficial</span>
          <span style={{ fontSize: 12, color: P.sb, marginLeft: 'auto' }}>
            Compra ${usdRates.compra.toLocaleString('es-AR')} · Venta ${usdRates.venta.toLocaleString('es-AR')}
          </span>
        </div>
      )}

      <Box>
        <Lbl>Últimos movimientos</Lbl>
        {mtx.length === 0 ? (
          <Nil
            icon="✨"
            t="Todavía no cargaste movimientos"
            sub="Empezá registrando tu primer gasto o ingreso."
            action="➕ Agregar movimiento"
            onAction={() => onAdd && onAdd('gasto')}
          />
        ) : (
          <>
            {/* Lo último CARGADO (createdAt), no lo de fecha más alta: si no, una
                cuota o un gasto con fecha a futuro queda siempre arriba */}
            {activeTx
              .filter((t) => t.cur === cur)
              .sort((a, b) =>
                String(b.createdAt || '') !== String(a.createdAt || '')
                  ? String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
                  : String(b.date || '').localeCompare(String(a.date || ''))
              )
              .slice(0, 3)
              .map((t) => (
                <TxRow
                  key={t.id}
                  t={t}
                  cur={cur}
                  mob={mob}
                  onClick={() => onEdit(t)}
                  customCats={customCats}
                />
              ))}
            <button
              onClick={() => onSeeAll && onSeeAll()}
              style={{
                width: '100%',
                marginTop: 8,
                background: 'transparent',
                border: `1px solid ${P.bd}`,
                color: P.ac,
                borderRadius: 12,
                padding: '10px',
                fontSize: 13,
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              Ver todos →
            </button>
          </>
        )}
      </Box>
    </div>
  );
}

function TxRow({ t, cur, mob, onClick, customCats }) {
  const cd = getCats(t.type, customCats).find((c) => c.n === t.cat);
  const isIn = t.type === 'ingreso';
  const isSav = t.type === 'ahorro';
  const isCambio = t.type === 'cambio';
  const rowColor = isIn ? P.gn : isSav || isCambio ? P.ac : P.rd;
  const rowBg = isIn ? P.gb : isSav || isCambio ? P.ac + '1A' : P.rb;
  const rowSign = isIn ? '+' : isCambio ? '💱 ' : isSav ? '→ ' : '−';
  return (
    <div
      onClick={onClick}
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        padding: mob ? '10px 12px' : '11px 14px',
        borderRadius: 14,
        background: P.cd,
        border: `1px solid ${P.bd}`,
        marginBottom: 6,
        cursor: 'pointer',
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: mob ? 8 : 10,
          minWidth: 0,
          flex: 1,
        }}
      >
        <div
          style={{
            width: mob ? 34 : 38,
            height: mob ? 34 : 38,
            borderRadius: 11,
            background: rowBg,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            fontSize: mob ? 14 : 16,
            flexShrink: 0,
          }}
        >
          {cd?.i || '📌'}
        </div>
        <div style={{ minWidth: 0 }}>
          <div
            style={{
              fontSize: mob ? 12 : 13,
              fontWeight: 500,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {t.recurring && (
              <span title="Pago recurrente" style={{ color: P.ac }}>
                🔁{' '}
              </span>
            )}
            {t.pending && (
              <span title="Programado · pendiente de pago" style={{ color: P.am }}>
                📅{' '}
              </span>
            )}
            {(t.cuotaInfo || t.cuotas > 1) && (
              <span
                title="Compra en cuotas"
                style={{
                  fontSize: 9,
                  color: P.sb,
                  background: P.c2,
                  borderRadius: 4,
                  padding: '1px 4px',
                  marginRight: 3,
                }}
              >
                💳 {t.cuotaInfo || `${t.cuotas} cuotas`}
              </span>
            )}
            {t.desc || t.sub || t.cat}
          </div>
          <div style={{ fontSize: 10, color: P.sb }}>
            {t.cat}
            {t.member || t.createdByName
              ? ` · ${t.member || t.createdByName}`
              : ''}{' '}
            ·{' '}
            {new Date(String(t.date).slice(0, 10) + 'T00:00:00').toLocaleDateString('es-AR', {
              day: 'numeric',
              month: 'short',
            })}
          </div>
        </div>
      </div>
      <span
        style={{
          fontSize: mob ? 12 : 14,
          fontWeight: 600,
          color: rowColor,
          flexShrink: 0,
        }}
      >
        {rowSign}
        {mob ? fmtS(t.amt, cur) : fmt(t.amt, cur)}
      </span>
    </div>
  );
}

/* ── INSIGHTS ── */
function useCountUp(target, ms = 650) {
  const [v, setV] = useState(0);
  useEffect(() => {
    let raf,
      start = null;
    const from = 0;
    const step = (t) => {
      if (start === null) start = t;
      const p = Math.min(1, (t - start) / ms);
      const eased = 1 - Math.pow(1 - p, 3);
      setV(from + (target - from) * eased);
      if (p < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [target, ms]);
  return v;
}

function InsightsTab({
  mob,
  cur,
  activeTx,
  month,
  byCat,
  totIn,
  totOut,
  totSav = 0,
  carry = 0,
  isGroup = false,
  mtx,
  budgets,
  saveBudgets,
  onAdd,
  customCats,
  onGoFilter,
  hideHero = false,
}) {
  const total = byCat.reduce((s, [, a]) => s + a, 0);
  const [expandedCat, setExpandedCat] = useState(null);
  const catSegments = byCat.map(([cat, amt], i) => ({
    cat,
    value: amt,
    color: CHART_COLORS[i % CHART_COLORS.length],
  }));
  const totCat = catSegments.reduce((s, x) => s + x.value, 0) || 1;
  const subsOf = (cat) => {
    const m = {};
    mtx
      .filter((t) => t.type === 'gasto' && !t.pending && t.cat === cat && !isTripTx(t))
      .forEach((t) => {
        const k = t.sub || 'Sin subcategoría';
        m[k] = (m[k] || 0) + t.amt;
      });
    return Object.entries(m).sort((a, b) => b[1] - a[1]);
  };
  // Gasto por subcategoría (Categoría · Subcategoría)
  const bySub = (() => {
    const m = {};
    mtx
      .filter((t) => t.type === 'gasto' && !t.pending && t.cur === cur)
      .forEach((t) => {
        const k = `${t.cat} · ${t.sub || 'Otros'}`;
        m[k] = (m[k] || 0) + t.amt;
      });
    return Object.entries(m).sort((a, b) => b[1] - a[1]);
  })();
  const subTotal = bySub.reduce((s, [, a]) => s + a, 0);
  // Contado (efectivo/transferencia) vs Crédito
  const gastosPagos = mtx.filter((t) => t.type === 'gasto' && !t.pending && t.cur === cur);
  const totContado = gastosPagos.filter((t) => t.pay !== 'credito').reduce((s, t) => s + t.amt, 0);
  const totCredito = gastosPagos.filter((t) => t.pay === 'credito').reduce((s, t) => s + t.amt, 0);
  const totContadoCredito = totContado + totCredito;
  // Por persona (solo grupo)
  const byMember = {};
  if (isGroup) {
    mtx
      .filter((t) => !t.pending && t.cur === cur)
      .forEach((t) => {
        const who = t.member || t.createdByName || '—';
        if (!byMember[who])
          byMember[who] = { ingreso: 0, gasto: 0, ahorro: 0 };
        if (byMember[who][t.type] != null)
          byMember[who][t.type] += t.amt;
      });
  }
  const memberRows = Object.entries(byMember).sort(
    (a, b) => b[1].gasto + b[1].ingreso - (a[1].gasto + a[1].ingreso)
  );
  const pctOf = (v, tot) => (tot > 0 ? Math.round((v / tot) * 100) : 0);
  const [bCat, setBCat] = useState('');
  const [bPct, setBPct] = useState('');
  const [balMode, setBalMode] = useState('mes');
  const [anim, setAnim] = useState(false);
  useEffect(() => {
    setAnim(false);
    const t = setTimeout(() => setAnim(true), 40);
    return () => clearTimeout(t);
  }, [month, cur]);
  const cIn = useCountUp(totIn);
  const cOut = useCountUp(totOut);
  const cSav = useCountUp(totSav);
  const cBal = totIn - totOut - totSav;
  const trend = useMemo(() => {
    const ms = [];
    let [y, m] = month.split('-').map(Number);
    for (let i = 5; i >= 0; i--) {
      let my = m - i,
        yy = y;
      while (my <= 0) {
        my += 12;
        yy--;
      }
      const k = `${yy}-${String(my).padStart(2, '0')}`;
      const t2 = activeTx.filter((t) => mk(t.date) === k && t.cur === cur);
      ms.push({
        l: MO[my - 1],
        inc: t2
          .filter((t) => t.type === 'ingreso')
          .reduce((s, t) => s + t.amt, 0),
        exp: t2
          .filter((t) => t.type === 'gasto')
          .reduce((s, t) => s + t.amt, 0),
      });
    }
    return ms;
  }, [activeTx, month, cur]);
  const maxT = Math.max(...trend.map((t) => Math.max(t.inc, t.exp)), 1);

  const cards = [
    { l: 'Ingresos', v: cIn, c: P.gn, bg: P.gb, e: '📈' },
    { l: 'Gastos', v: cOut, c: P.rd, bg: P.rb, e: '📉' },
    { l: 'Ahorro', v: cSav, c: P.ac, bg: P.ab, e: '🏦' },
  ];

  return (
    <div
      style={{ display: 'flex', flexDirection: 'column', gap: mob ? 10 : 14 }}
    >
      {/* Hero compacto */}
      {!hideHero && (
      <Box style={{ background: P.bal, padding: mob ? 20 : 22 }}>
        <div style={{ fontSize: 11, fontWeight: 500, color: 'rgba(255,255,255,.5)', textTransform: 'uppercase', letterSpacing: 0.7, marginBottom: 4 }}>
          Balance de {MOF[Number(month.slice(5, 7)) - 1]}
        </div>
        <div style={{ fontSize: bigNumSize(fmtS(cBal, cur), mob), fontWeight: 800, color: cBal < 0 ? P.rd : '#fff', lineHeight: 1.05, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap', overflow: 'hidden' }}>
          {fmtS(cBal, cur)}
        </div>
        {carry !== 0 && (
          <div style={{ display: 'flex', gap: 20, marginTop: 6 }}>
            <div>
              <div style={{ fontSize: 10, fontWeight: 500, color: 'rgba(255,255,255,.45)', textTransform: 'uppercase', letterSpacing: 0.4 }}>Este mes</div>
              <div style={{ fontSize: 14, fontWeight: 700, color: cBal >= 0 ? P.gn : P.rd }}>{fmtS(cBal, cur)}</div>
            </div>
            <div>
              <div style={{ fontSize: 10, fontWeight: 500, color: 'rgba(255,255,255,.45)', textTransform: 'uppercase', letterSpacing: 0.4 }}>Acumulado</div>
              <div style={{ fontSize: 14, fontWeight: 700, color: cBal + carry >= 0 ? P.gn : P.rd }}>{fmtS(cBal + carry, cur)}</div>
            </div>
          </div>
        )}
        {isGroup && memberRows.length > 0 && (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, marginTop: 6 }}>
            {memberRows.map(([who, m]) => {
              const q = m.ingreso - m.gasto - m.ahorro;
              return (
                <span key={who} onClick={() => onGoFilter && onGoFilter('gasto', '', undefined, who)} style={{ fontSize: 11, color: 'rgba(255,255,255,.55)', cursor: onGoFilter ? 'pointer' : 'default', textDecoration: onGoFilter ? 'underline' : 'none', textUnderlineOffset: 3 }}>
                  {who.split(' ')[0]}: <b style={{ color: q >= 0 ? P.gn : P.rd }}>{fmtS(q, cur)}</b>
                </span>
              );
            })}
          </div>
        )}
        <div style={{ display: 'flex', gap: 8, marginTop: 14, borderTop: '1px solid rgba(255,255,255,.12)', paddingTop: 14 }}>
          {[['Ingresos', cIn, P.gn, 'ingreso'], ['Gastos', cOut, P.rd, 'gasto'], ['Ahorro', cSav, 'rgba(255,255,255,.9)', 'ahorro']].map(([l, v, c, ftype], i) => (
            <Fragment key={l}>
              {i > 0 && <div style={{ width: 1, background: 'rgba(255,255,255,.12)', flexShrink: 0 }} />}
              <div
                onClick={() => onGoFilter && onGoFilter(ftype)}
                style={{ flex: 1, minWidth: 0, paddingLeft: i > 0 ? 14 : 0, cursor: onGoFilter ? 'pointer' : 'default' }}
              >
                <div style={{ fontSize: 11, color: 'rgba(255,255,255,.45)', fontWeight: 500 }}>{l}</div>
                <div style={{ fontSize: smallNumSize(fmtS(Math.round(v), cur), mob), fontWeight: 700, color: c, fontVariantNumeric: 'tabular-nums', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {fmtS(Math.round(v), cur)}
                </div>
              </div>
            </Fragment>
          ))}
        </div>
      </Box>
      )}

      {(() => {
        const displayBal = balMode === 'acum' ? cBal + carry : cBal;
        if (displayBal <= 0) return null;
        return (
          <Box
            style={{
              background: `linear-gradient(135deg,${P.gn}12,${P.ac}0A)`,
              border: `1px solid ${P.gn}22`,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
              <div style={{ fontSize: 15, fontWeight: 700, color: P.tx }}>
                💰 Te quedan {fmtS(displayBal, cur)}
              </div>
              <div style={{ display: 'flex', background: 'rgba(0,0,0,.06)', borderRadius: 8, padding: 2 }}>
                {[['mes', 'Este mes'], ['acum', 'Acumulado']].map(([v, l]) => (
                  <button
                    key={v}
                    onClick={() => setBalMode(v)}
                    style={{
                      fontSize: 10,
                      fontWeight: 600,
                      padding: '4px 8px',
                      border: 'none',
                      borderRadius: 6,
                      cursor: 'pointer',
                      background: balMode === v ? P.ac : 'transparent',
                      color: balMode === v ? '#fff' : P.sb,
                      transition: 'all .15s',
                    }}
                  >{l}</button>
                ))}
              </div>
            </div>
            <div style={{ fontSize: 12, color: P.sb }}>
              {balMode === 'acum'
                ? `Este mes ${fmtS(cBal, cur)} + arrastre ${fmtS(carry, cur)}`
                : '¿Qué vas a hacer con ellos? 👀'}
            </div>
            <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
              <button
                onClick={() => onAdd && onAdd('ahorro')}
                style={{
                  flex: 1,
                  background: P.ac,
                  color: '#fff',
                  border: 'none',
                  borderRadius: 12,
                  padding: '10px',
                  fontSize: 13,
                  fontWeight: 600,
                  cursor: 'pointer',
                }}
              >
                🏦 Ahorrar una parte
              </button>
              <button
                onClick={() => onAdd && onAdd('gasto')}
                style={{
                  flex: 1,
                  background: 'transparent',
                  color: P.tx,
                  border: `1px solid ${P.bd}`,
                  borderRadius: 12,
                  padding: '10px',
                  fontSize: 13,
                  fontWeight: 600,
                  cursor: 'pointer',
                }}
              >
                📉 Registrar un gasto
              </button>
            </div>
          </Box>
        );
      })()}


      <Box>
        <Lbl>Tendencia 6 meses</Lbl>
        <div
          style={{
            display: 'flex',
            alignItems: 'flex-end',
            gap: mob ? 4 : 10,
            height: 120,
            marginTop: 8,
          }}
        >
          {trend.map((t, i) => (
            <div
              key={i}
              style={{
                flex: 1,
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                gap: 3,
              }}
            >
              <div
                style={{
                  display: 'flex',
                  gap: 2,
                  alignItems: 'flex-end',
                  height: 100,
                  width: '100%',
                }}
              >
                <div
                  title={`Ingresos ${fmt(t.inc, cur)}`}
                  style={{
                    flex: 1,
                    background: P.gn,
                    borderRadius: '3px 3px 0 0',
                    height: anim ? `${Math.max(3, (t.inc / maxT) * 100)}%` : '3%',
                    opacity: i === trend.length - 1 ? 1 : 0.7,
                    transition: 'height 0.6s cubic-bezier(.22,1,.36,1)',
                  }}
                />
                <div
                  title={`Gastos ${fmt(t.exp, cur)}`}
                  style={{
                    flex: 1,
                    background: P.rd,
                    borderRadius: '3px 3px 0 0',
                    height: anim ? `${Math.max(3, (t.exp / maxT) * 100)}%` : '3%',
                    opacity: i === trend.length - 1 ? 1 : 0.7,
                    transition: 'height 0.6s cubic-bezier(.22,1,.36,1)',
                  }}
                />
              </div>
              <span
                style={{
                  fontSize: 9,
                  color: i === trend.length - 1 ? P.ac : P.sb,
                  fontWeight: i === trend.length - 1 ? 700 : 500,
                }}
              >
                {t.l}
              </span>
            </div>
          ))}
        </div>
      </Box>

      {totContadoCredito > 0 && (
        <Box>
          <Lbl>Contado vs Crédito</Lbl>
          <div style={{ display: 'flex', gap: 14 }}>
            <div style={{ flex: 1 }}>
              <div style={{ fontSize: 11, color: P.sb, marginBottom: 2 }}>💵 Contado</div>
              <div style={{ fontSize: 18, fontWeight: 700, color: P.gn }}>{fmtS(totContado, cur)}</div>
              <div style={{ fontSize: 11, color: P.sb, marginTop: 1 }}>{Math.round((totContado / totContadoCredito) * 100)}%</div>
            </div>
            <div style={{ width: 1, background: P.bd }} />
            <div style={{ flex: 1 }}>
              <div style={{ fontSize: 11, color: P.sb, marginBottom: 2 }}>💳 Crédito</div>
              <div style={{ fontSize: 18, fontWeight: 700, color: P.rd }}>{fmtS(totCredito, cur)}</div>
              <div style={{ fontSize: 11, color: P.sb, marginTop: 1 }}>{Math.round((totCredito / totContadoCredito) * 100)}%</div>
            </div>
          </div>
          <div style={{ height: 7, borderRadius: 4, background: P.bd, overflow: 'hidden', marginTop: 12 }}>
            <div style={{ width: `${(totContado / totContadoCredito) * 100}%`, height: '100%', background: P.gn, borderRadius: 4 }} />
          </div>
        </Box>
      )}

      {Object.keys(budgets).length > 0 && (
        <Box>
          <Lbl>🎯 Presupuesto vs gasto real</Lbl>
          {Object.entries(budgets).map(([cat, pct]) => {
            const budget = (totIn * pct) / 100;
            const spent = byCat.find(([c]) => c === cat)?.[1] || 0;
            const ratio = budget > 0 ? spent / budget : 0;
            const col = ratio > 1 ? P.rd : ratio >= 0.8 ? P.am : P.gn;
            return (
              <div key={cat} style={{ marginBottom: 10 }}>
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    fontSize: 12,
                    marginBottom: 3,
                  }}
                >
                  <span style={{ fontWeight: 600 }}>{cat}</span>
                  <span style={{ color: P.sb }}>
                    <b style={{ color: col }}>{fmtS(spent, cur)}</b> /{' '}
                    {fmtS(budget, cur)}
                  </span>
                </div>
                <div
                  style={{
                    height: 9,
                    background: P.c2,
                    borderRadius: 6,
                    overflow: 'hidden',
                  }}
                >
                  <div
                    style={{
                      height: '100%',
                      width: anim
                        ? `${Math.min(100, ratio * 100)}%`
                        : '0%',
                      background: col,
                      borderRadius: 6,
                      transition: 'width 0.7s cubic-bezier(.22,1,.36,1)',
                    }}
                  />
                </div>
                <div style={{ fontSize: 10, color: col, marginTop: 2 }}>
                  {ratio > 1
                    ? `Te pasaste ${fmtS(spent - budget, cur)} 🔴`
                    : ratio >= 0.8
                    ? `Vas al ${Math.round(ratio * 100)}% ⚠️`
                    : `Usaste el ${Math.round(ratio * 100)}% ✅`}
                </div>
              </div>
            );
          })}
          <div style={{ fontSize: 10, color: P.sb, marginTop: 2 }}>
            El presupuesto se calcula como % de tus ingresos del mes.
          </div>
        </Box>
      )}
      <Box>
        <Lbl>Presupuesto por categoría (%)</Lbl>
        <div
          style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 6 }}
        >
          <select
            value={bCat}
            onChange={(e) => setBCat(e.target.value)}
            style={{
              flex: 1,
              minWidth: 120,
              background: P.c2,
              border: `1px solid ${P.bd}`,
              color: P.tx,
              padding: '8px',
              borderRadius: 10,
              fontSize: 12,
              colorScheme: P.bg === P_DARK.bg ? 'dark' : 'light',
            }}
          >
            <option value="">Categoría...</option>
            {getCats('gasto', customCats).map((c) => (
              <option key={c.n} value={c.n}>
                {c.i} {c.n}
              </option>
            ))}
          </select>
          <input
            type="number"
            placeholder="%"
            value={bPct}
            onChange={(e) => setBPct(e.target.value)}
            style={{
              width: 55,
              background: P.c2,
              border: `1px solid ${P.bd}`,
              color: P.tx,
              padding: '8px',
              borderRadius: 10,
              fontSize: 12,
              textAlign: 'center',
            }}
          />
          <button
            onClick={() => {
              if (bCat && bPct) {
                saveBudgets({ ...budgets, [bCat]: Number(bPct) });
                setBCat('');
                setBPct('');
              }
            }}
            style={{
              background: P.ac,
              border: 'none',
              color: '#fff',
              padding: '8px 14px',
              borderRadius: 10,
              cursor: 'pointer',
              fontSize: 12,
              fontWeight: 600,
            }}
          >
            OK
          </button>
        </div>
        {Object.keys(budgets).length > 0 && (
          <div
            style={{ marginTop: 8, display: 'flex', flexWrap: 'wrap', gap: 4 }}
          >
            {Object.entries(budgets).map(([cat, pct]) => (
              <div
                key={cat}
                style={{
                  background: P.c2,
                  borderRadius: 8,
                  padding: '3px 8px',
                  fontSize: 10,
                  display: 'flex',
                  alignItems: 'center',
                  gap: 4,
                }}
              >
                {cat}: {pct}%
                <button
                  onClick={() => {
                    const n = { ...budgets };
                    delete n[cat];
                    saveBudgets(n);
                  }}
                  style={{
                    background: 'transparent',
                    border: 'none',
                    color: P.sb,
                    cursor: 'pointer',
                    fontSize: 9,
                  }}
                >
                  ✕
                </button>
              </div>
            ))}
          </div>
        )}
      </Box>
    </div>
  );
}

/* ── GOALS ── */
function GoalsTab({
  mob,
  cur,
  goals,
  addGoal,
  updGoal,
  delGoal,
  totIn,
  totOut,
  efund,
  setEfund,
  savings = [],
  setSavings,
  usdBuys = [],
  delTx,
  activeTx = [],
  month,
  onGoFilter,
  onAdd,
  userName,
  cards = [],
  trips = [],
  saveTrips,
  investments = [],
  saveInvestments,
  scopeTx = [],
  onEdit,
}) {
  const [showUsd, setShowUsd] = useState(false);
  const [showAdd, setShowAdd] = useState(false);
  const [gn, setGn] = useState('');
  const [gt, setGt] = useState('');
  const [gi, setGi] = useState('🎯');
  const [addAmt, setAddAmt] = useState({});
  const [showEF, setShowEF] = useState(false);
  // Mis ahorros (saldo inicial / patrimonio)
  const [sN, setSN] = useState('');
  const [sA, setSA] = useState('');
  const [sC, setSC] = useState('ARS');
  const addSaving = () => {
    if (!sN.trim() || !Number(sA)) return;
    setSavings([
      ...savings,
      {
        id: 'sv' + sN + sA + savings.length,
        name: sN.trim(),
        amount: Number(sA),
        cur: sC,
      },
    ]);
    setSN('');
    setSA('');
  };
  const delSaving = (id) => setSavings(savings.filter((s) => s.id !== id));
  const [editSavId, setEditSavId] = useState(null);
  const [editAmt, setEditAmt] = useState('');
  const startEditSaving = (s) => {
    setEditSavId(s.id);
    setEditAmt(String(s.amount));
  };
  const saveEditSaving = () => {
    const n = Number(String(editAmt).replace(',', '.'));
    if (n > 0) {
      setSavings(savings.map((s) => (s.id === editSavId ? { ...s, amount: n } : s)));
    }
    setEditSavId(null);
    setEditAmt('');
  };
  const savArs = savings
    .filter((s) => s.cur === 'ARS')
    .reduce((a, s) => a + s.amount, 0);
  const savUsd = savings.filter((s) => s.cur === 'USD').reduce((a, s) => a + s.amount, 0);
  const iS = {
    background: P.c2,
    border: `1px solid ${P.bd}`,
    color: P.tx,
    padding: '10px 12px',
    borderRadius: 10,
    fontSize: 13,
  };
  const efTarget = Number(efund.target || 0);
  const myIncomeType = efund.tipoPorMiembro?.[userName] || 'freelance';
  const setMyIncomeType = (v) =>
    setEfund({ ...efund, tipoPorMiembro: { ...(efund.tipoPorMiembro || {}), [userName]: v } });
  const incomeTypeEntries = Object.entries(efund.tipoPorMiembro || {});
  // Saldos por persona: ahorrado menos lo gastado desde cada bolsillo
  const savByMember = savingsByMember(activeTx, cur, userName);
  const savMembers = Object.keys(savByMember).sort();
  const efSaved = savMembers.reduce((s, w) => s + savByMember[w].efund, 0);

  // Ahorro mes a mes: cuánto se cargó como tipo "ahorro" en cada uno de los
  // últimos 6 meses (separado de Patrimonio, que es el saldo manual), separado por
  // quién lo cargó (campo member, en espacios compartidos)
  // Terracota + verde para diferenciar a las dos personas; colores extra
  // por si el espacio tiene más de dos integrantes
  const memberColors = ['#C1592F', P.gn, P.ac, P.pu];
  const ahorroMembers = [];
  const memberKey = (t) => t.member || t.createdByName || userName || 'Vos';
  const ahorroMeses = (() => {
    const base = month || td().slice(0, 7);
    const [y, m] = base.split('-').map(Number);
    const arr = [];
    for (let i = 5; i >= 0; i--) {
      let yy = y;
      let mm = m - i;
      while (mm <= 0) {
        mm += 12;
        yy -= 1;
      }
      const key = `${yy}-${String(mm).padStart(2, '0')}`;
      const monthTx = activeTx.filter(
        (t) => t.type === 'ahorro' && t.cur === cur && mk(t.date) === key
      );
      // Lo que fue directo al fondo de emergencia se descuenta del ahorro general
      const netAmt = (t) => Math.max(0, t.amt - (t.efund ? (t.efundAmt ?? t.amt) : 0));
      const byMember = {};
      monthTx.forEach((t) => {
        const who = memberKey(t);
        const n = netAmt(t);
        if (n <= 0) return;
        byMember[who] = (byMember[who] || 0) + n;
        if (!ahorroMembers.includes(who)) ahorroMembers.push(who);
      });
      const total = monthTx.reduce((s, t) => s + netAmt(t), 0);
      const ingresoTx = activeTx.filter((t) => t.type === 'ingreso' && t.cur === cur && mk(t.date) === key);
      const ingresoMes = ingresoTx.reduce((s, t) => s + t.amt, 0);
      const ingresoPorMiembroM = {};
      ingresoTx.forEach((t) => {
        const who = memberKey(t);
        ingresoPorMiembroM[who] = (ingresoPorMiembroM[who] || 0) + t.amt;
      });
      const pct = ingresoMes > 0 ? Math.round((total / ingresoMes) * 100) : null;
      const pctByMember = {};
      ahorroMembers.forEach((who) => {
        const ing = ingresoPorMiembroM[who] || 0;
        pctByMember[who] = ing > 0 ? Math.round(((byMember[who] || 0) / ing) * 100) : null;
      });
      arr.push({ key, label: MO[mm - 1], total, byMember, pct, pctByMember });
    }
    return arr;
  })();

  // Gasto mes a mes: % de lo que ingresó ese mes que se fue en gastos
  // (diarios + recurrentes/fijos/suscripciones/cuotas ya facturados),
  // separado por quién lo gastó (campo member, en espacios compartidos)
  const gastoMembers = [];
  const gastoMeses = (() => {
    const base = month || td().slice(0, 7);
    const [y, m] = base.split('-').map(Number);
    const arr = [];
    for (let i = 5; i >= 0; i--) {
      let yy = y;
      let mm = m - i;
      while (mm <= 0) {
        mm += 12;
        yy -= 1;
      }
      const key = `${yy}-${String(mm).padStart(2, '0')}`;
      const gastoTx = chargesForMonth(activeTx, key, cards, true)
        .filter((t) => t.type === 'gasto' && t.cur === cur && !t.pending);
      const byMember = {};
      gastoTx.forEach((t) => {
        const who = memberKey(t);
        byMember[who] = (byMember[who] || 0) + t.amt;
        if (!gastoMembers.includes(who)) gastoMembers.push(who);
      });
      const totalGasto = gastoTx.reduce((s, t) => s + t.amt, 0);
      const ingresoTx = activeTx.filter((t) => t.type === 'ingreso' && t.cur === cur && mk(t.date) === key);
      const ingresoMes = ingresoTx.reduce((s, t) => s + t.amt, 0);
      const ingresoPorMiembro = {};
      ingresoTx.forEach((t) => {
        const who = memberKey(t);
        ingresoPorMiembro[who] = (ingresoPorMiembro[who] || 0) + t.amt;
      });
      const pct = ingresoMes > 0 ? Math.round((totalGasto / ingresoMes) * 100) : null;
      const pctByMember = {};
      gastoMembers.forEach((who) => {
        const ing = ingresoPorMiembro[who] || 0;
        pctByMember[who] = ing > 0 ? Math.round(((byMember[who] || 0) / ing) * 100) : null;
      });
      arr.push({ key, label: MO[mm - 1], total: totalGasto, byMember, pct, pctByMember });
    }
    return arr;
  })();
  const ahorroTotal6m = ahorroMeses.reduce((s, m) => s + m.total, 0);
  // Mismo color para la misma persona en Ahorro y en Gasto (en vez de
  // depender del orden en que aparece en cada gráfico por separado)
  const allChartMembers = Array.from(new Set([...ahorroMembers, ...gastoMembers])).sort();
  // Leandro = terracota, Mica = verde (por nombre); cualquier otro integrante
  // toma un color de respaldo según su orden
  const colorForMember = (who) => {
    const n = String(who || '').toLowerCase();
    if (n.includes('lean')) return '#C1592F';
    if (n.includes('mica')) return P.gn;
    const extras = [P.ac, P.pu, P.am];
    const others = allMembers.filter((w) => !/lean|mica/i.test(w)).concat(allChartMembers.filter((w) => !/lean|mica/i.test(w)));
    const idx = Array.from(new Set(others)).indexOf(who);
    return extras[(idx < 0 ? 0 : idx) % extras.length];
  };

  // Análisis del mes: ingreso vs. egreso ya pagado vs. TODOS los recurrentes/
  // fijos/suscripciones/cuotas del mes, estén tildados (ya pagados) o no
  // (todavía no se registró el pago). Se toma el monto de la última
  // instancia conocida de cada serie como lo que corresponde este mes.
  const whoOf = (t) => t.member || t.createdByName || userName || 'Vos';
  const mtxAll = chargesForMonth(activeTx, month, cards, true).filter((t) => t.cur === cur);

  const doneThisMonthSerie = (serieId) =>
    activeTx.some((t) => t.serieId === serieId && mk(t.date) === month && !t.pending);
  const recTemplates = {};
  activeTx.forEach((t) => {
    if (t.type === 'gasto' && t.recurring && t.serieId && !t.paused) {
      if (!recTemplates[t.serieId] || t.date > recTemplates[t.serieId].date) {
        recTemplates[t.serieId] = t;
      }
    }
  });

  const ingresosPorMiembro = {};
  const gastosPorMiembro = {};
  const recurrentesPorMiembro = {};
  const ahorradoPorMiembro = {};
  mtxAll.forEach((t) => {
    if (t.pending) return;
    const who = whoOf(t);
    if (t.type === 'ingreso') ingresosPorMiembro[who] = (ingresosPorMiembro[who] || 0) + t.amt;
    else if (t.type === 'gasto' && !t.fromSav) gastosPorMiembro[who] = (gastosPorMiembro[who] || 0) + t.amt;
    else if (t.type === 'ahorro') ahorradoPorMiembro[who] = (ahorradoPorMiembro[who] || 0) + t.amt;
  });
  Object.values(recTemplates).forEach((t) => {
    if (t.cur !== cur || doneThisMonthSerie(t.serieId)) return;
    const who = whoOf(t);
    recurrentesPorMiembro[who] = (recurrentesPorMiembro[who] || 0) + t.amt;
  });

  // Arrastre por persona: lo que quedó sin ahorrar en los meses anteriores
  // (ingresos − gastos − ahorros acumulados). Se suma a lo disponible de este
  // mes; si alguien gastó de más, resta. Solo para el mes en curso (o futuros):
  // un mes pasado muestra cómo cerró ese mes, sin arrastre.
  const isPastMonth = month < td().slice(0, 7);
  const arrastrePorMiembro = {};
  if (!isPastMonth) new Set(activeTx.map((t) => mk(t.date)).filter((k) => k && k < month)).forEach((k) => {
    chargesForMonth(activeTx, k, cards, true)
      .filter((t) => t.cur === cur && !t.pending)
      .forEach((t) => {
        const w = whoOf(t);
        if (t.type === 'ingreso') arrastrePorMiembro[w] = (arrastrePorMiembro[w] || 0) + t.amt;
        else if ((t.type === 'gasto' && !t.fromSav) || t.type === 'ahorro') arrastrePorMiembro[w] = (arrastrePorMiembro[w] || 0) - t.amt;
      });
  });
  Object.keys(arrastrePorMiembro).forEach((w) => {
    arrastrePorMiembro[w] = Math.round(arrastrePorMiembro[w]);
    if (!arrastrePorMiembro[w]) delete arrastrePorMiembro[w];
  });
  const totalArrastre = Object.values(arrastrePorMiembro).reduce((s, v) => s + v, 0);

  const allMembers = Array.from(
    new Set([...Object.keys(ingresosPorMiembro), ...Object.keys(gastosPorMiembro), ...Object.keys(recurrentesPorMiembro), ...Object.keys(ahorradoPorMiembro), ...Object.keys(arrastrePorMiembro)])
  );
  const totIn2 = Object.values(ingresosPorMiembro).reduce((s, v) => s + v, 0);
  const totOut2 = Object.values(gastosPorMiembro).reduce((s, v) => s + v, 0);
  const totalComprometido = Object.values(recurrentesPorMiembro).reduce((s, v) => s + v, 0);
  const totalYaAhorrado = Object.values(ahorradoPorMiembro).reduce((s, v) => s + v, 0);
  const disponiblePorMiembro = allMembers.map((who) => {
    const ingresoM = ingresosPorMiembro[who] || 0;
    const gastoTotalM = (gastosPorMiembro[who] || 0) + (recurrentesPorMiembro[who] || 0);
    return {
      who,
      ingreso: ingresoM,
      gastado: gastoTotalM,
      pctGastado: ingresoM > 0 ? Math.round((gastoTotalM / ingresoM) * 100) : null,
      arrastre: arrastrePorMiembro[who] || 0,
      disponible: ingresoM + (arrastrePorMiembro[who] || 0) - gastoTotalM - (ahorradoPorMiembro[who] || 0),
    };
  });
  const disponibleProyectado = totIn2 + totalArrastre - totOut2 - totalComprometido - totalYaAhorrado;
  const recomendado = Math.max(0, disponibleProyectado);

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: mob ? 10 : 14,
        paddingTop: 8,
      }}
    >
      <Box style={{ padding: mob ? 16 : 20 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 }}>
          <Lbl>📊 Análisis de {MOF[Number(month.slice(5, 7)) - 1]}</Lbl>
        </div>

        {/* Resultado principal */}
        <div
          style={{
            background: disponibleProyectado > 0 ? P.gb : P.rb,
            border: `1px solid ${(disponibleProyectado > 0 ? P.gn : P.rd)}25`,
            borderRadius: 16,
            padding: mob ? 14 : 18,
            marginBottom: 14,
          }}
        >
          <div style={{ fontSize: 12, fontWeight: 600, color: disponibleProyectado > 0 ? P.gn : P.rd }}>
            {isPastMonth
              ? disponibleProyectado > 0
                ? `Te sobró en ${MOF[Number(month.slice(5, 7)) - 1].toLowerCase()}`
                : `En ${MOF[Number(month.slice(5, 7)) - 1].toLowerCase()} faltaron`
              : disponibleProyectado > 0
              ? 'Podés ahorrar este mes'
              : 'Este mes te faltarían'}
          </div>
          <div style={{ fontSize: mob ? 30 : 36, fontWeight: 800, color: disponibleProyectado > 0 ? P.gn : P.rd, lineHeight: 1.1, marginTop: 2, fontVariantNumeric: 'tabular-nums' }}>
            {fmt(Math.abs(disponibleProyectado), cur)}
          </div>
          <div style={{ fontSize: 11, color: P.sb, marginTop: 6, lineHeight: 1.4 }}>
            {isPastMonth
              ? 'Así cerró ese mes. Lo que no se ahorró pasó como plata disponible a los meses siguientes.'
              : disponibleProyectado > 0
              ? 'Ya descontamos lo gastado, los recurrentes que faltan pagar y lo que ya ahorraste.'
              : 'Entre lo gastado, los recurrentes que faltan pagar y lo ya ahorrado, no alcanza lo que ingresó.'}
            {totalArrastre !== 0 && (
              <> {totalArrastre > 0 ? 'Incluye' : 'Descuenta'} <b>{fmt(Math.abs(totalArrastre), cur)}</b> {totalArrastre > 0 ? 'que tenés disponible de meses anteriores (lo que no se ahorró ni se gastó).' : 'que faltó en meses anteriores.'}</>
            )}
          </div>
          {/* Separado por persona (espacios compartidos) */}
          {allMembers.length > 1 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 12, paddingTop: 12, borderTop: `1px solid ${P.bd}` }}>
              {disponiblePorMiembro.map(({ who, disponible }) => (
                <div key={who} style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <span style={{ width: 8, height: 8, borderRadius: '50%', background: colorForMember(who), flexShrink: 0 }} />
                  <span style={{ flex: 1, fontSize: 13, color: P.tx }}>
                    {who.split(' ')[0]}{' '}
                    <span style={{ fontSize: 11, color: P.sb }}>
                      {isPastMonth ? (disponible >= 0 ? 'le sobró' : 'le faltó') : disponible >= 0 ? 'puede ahorrar' : 'le faltaría'}
                    </span>{' '}
                    <b style={{ color: disponible >= 0 ? P.gn : P.rd }}>{fmt(Math.abs(disponible), cur)}</b>
                  </span>
                  {!isPastMonth && disponible > 0 && onAdd && (
                    <button
                      onClick={() => onAdd('ahorro', { amt: Math.round(disponible), member: who })}
                      style={{ background: P.gn, border: 'none', color: '#fff', padding: '7px 12px', borderRadius: 10, cursor: 'pointer', fontSize: 12, fontWeight: 700 }}
                    >
                      Ahorrar
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
          {!isPastMonth && disponibleProyectado > 0 && onAdd && allMembers.length <= 1 && (
            <button
              onClick={() => onAdd('ahorro', { amt: recomendado })}
              style={{ marginTop: 12, width: '100%', background: P.gn, border: 'none', color: '#fff', padding: '11px 12px', borderRadius: 12, cursor: 'pointer', fontSize: 13, fontWeight: 700 }}
            >
              + Ahorrar {fmt(recomendado, cur)}
            </button>
          )}
        </div>

        {/* Cómo se reparte el ingreso */}
        {(() => {
          const segs = [
            { l: 'Gastado', v: totOut2, c: P.rd },
            { l: 'Recurrentes por pagar', v: totalComprometido, c: P.am },
            { l: 'Ya ahorrado', v: totalYaAhorrado, c: P.ac },
            { l: 'Disponible', v: Math.max(0, disponibleProyectado), c: P.gn },
          ];
          const base = Math.max(totIn2 + Math.max(0, totalArrastre), segs.reduce((s, x) => s + x.v, 0), 1);
          return (
            <>
              <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', marginBottom: 6 }}>
                <span style={{ fontSize: 11, fontWeight: 600, color: P.sb }}>Cómo se reparte lo que ingresó</span>
                <span style={{ fontSize: 13, fontWeight: 700, color: P.gn, textAlign: 'right' }}>
                  {fmtS(totIn2, cur)}
                  {totalArrastre !== 0 && (
                    <span style={{ display: 'block', fontSize: 10, fontWeight: 500, color: P.sb }}>
                      {totalArrastre > 0 ? '+' : '−'} {fmtS(Math.abs(totalArrastre), cur)} de meses anteriores
                    </span>
                  )}
                </span>
              </div>
              <div style={{ display: 'flex', height: 12, borderRadius: 6, overflow: 'hidden', background: P.c2, gap: 2 }}>
                {segs.map((s) => s.v > 0 && (
                  <div key={s.l} title={`${s.l}: ${fmtS(s.v, cur)}`} style={{ width: `${(s.v / base) * 100}%`, background: s.c }} />
                ))}
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, marginTop: 12 }}>
                {segs.map((s) => (
                  <div key={s.l} style={{ background: P.c2, borderRadius: 12, padding: '9px 11px' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <span style={{ width: 8, height: 8, borderRadius: '50%', background: s.c, flexShrink: 0 }} />
                      <span style={{ fontSize: 10, color: P.sb, fontWeight: 600 }}>{s.l}</span>
                    </div>
                    <div style={{ fontSize: mob ? 14 : 15, fontWeight: 700, color: P.tx, marginTop: 3, fontVariantNumeric: 'tabular-nums' }}>{fmtS(s.v, cur)}</div>
                    <div style={{ fontSize: 10, color: P.sb }}>{totIn2 > 0 ? Math.round((s.v / totIn2) * 100) : 0}% del ingreso</div>
                  </div>
                ))}
              </div>
            </>
          );
        })()}
        <div style={{ fontSize: 10, color: P.sb, marginTop: 10, lineHeight: 1.4 }}>
          "Recurrentes por pagar" suma los recurrentes y suscripciones del mes que todavía no tildaste (con el último monto conocido).
        </div>

        {/* Por persona */}
        {allMembers.length > 1 && (
          <div style={{ marginTop: 16 }}>
            <div style={{ fontSize: 11, fontWeight: 600, color: P.sb, marginBottom: 8 }}>Por persona</div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {disponiblePorMiembro.map(({ who, ingreso, gastado, pctGastado, arrastre, disponible }) => {
                const c = colorForMember(who);
                const over = pctGastado != null && pctGastado > 100;
                return (
                  <div key={who} onClick={() => onGoFilter && onGoFilter('gasto', '', undefined, who)} style={{ background: P.c2, borderRadius: 14, padding: '12px 14px', borderLeft: `4px solid ${c}`, cursor: onGoFilter ? 'pointer' : 'default' }}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                      <span style={{ fontSize: 14, fontWeight: 700, color: P.tx }}>{who.split(' ')[0]}</span>
                      <span style={{ fontSize: 13, fontWeight: 700, color: disponible >= 0 ? P.gn : P.rd, textAlign: 'right' }}>
                        {disponible >= 0 ? 'Puede ahorrar ' : 'Le faltarían '}{fmt(Math.abs(disponible), cur)}
                      </span>
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 8, marginBottom: 4 }}>
                      <span style={{ fontSize: 11, color: P.sb }}>
                        Gastó {fmtS(gastado, cur)} de {fmtS(ingreso, cur)}
                        {arrastre !== 0 && ` (${arrastre > 0 ? '+' : '−'} ${fmtS(Math.abs(arrastre), cur)} anterior)`}
                      </span>
                      <span style={{ fontSize: 12, fontWeight: 800, color: over ? P.rd : c }}>{pctGastado != null ? `${pctGastado}%` : '—'}</span>
                    </div>
                    <div style={{ height: 7, borderRadius: 4, background: P.bd, overflow: 'hidden' }}>
                      <div style={{ width: `${Math.min(100, pctGastado ?? 0)}%`, height: '100%', borderRadius: 4, background: over ? P.rd : c, transition: 'width .4s ease' }} />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </Box>

      <InvestBox investments={investments} saveInvestments={saveInvestments} cur={cur} onAdd={onAdd} />

      <Box>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 4 }}>
          <Lbl>🏦 Ahorro mes a mes</Lbl>
          <span style={{ fontSize: 12, fontWeight: 700, color: P.gn }}>{fmtS(ahorroTotal6m, cur)}</span>
        </div>
        <div style={{ fontSize: 11, color: P.sb, marginBottom: 12 }}>
          Lo que cargaste como "ahorro" (inversiones, plazo fijo, etc.) cada mes. Tocá un mes para ver esos movimientos.
        </div>
        {savMembers.length > 0 && (
          <div style={{ background: P.c2, borderRadius: 10, padding: '8px 10px', marginBottom: 12 }}>
            <div style={{ fontSize: 10, color: P.sb, marginBottom: 4 }}>💰 Disponible en ahorro (descontando gastos pagados con ahorro)</div>
            <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap' }}>
              {savMembers.map((w) => (
                <span key={w} style={{ fontSize: 12, color: P.tx }}>
                  <span style={{ display: 'inline-block', width: 8, height: 8, borderRadius: '50%', background: colorForMember(w), marginRight: 5 }} />
                  {w}: <b style={{ color: savByMember[w].general < 0 ? P.rd : P.tx }}>{fmt(savByMember[w].general, cur)}</b>
                </span>
              ))}
            </div>
          </div>
        )}
        {ahorroMembers.length > 1 && (
          <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', marginBottom: 10 }}>
            {ahorroMembers.map((who) => (
              <div key={who} onClick={() => onGoFilter && onGoFilter('ahorro', '', undefined, who)} style={{ display: 'flex', alignItems: 'center', gap: 5, cursor: onGoFilter ? 'pointer' : 'default' }}>
                <span style={{ width: 8, height: 8, borderRadius: '50%', background: colorForMember(who) }} />
                <span style={{ fontSize: 10, color: P.sb, textDecoration: onGoFilter ? 'underline' : 'none' }}>{who}</span>
              </div>
            ))}
          </div>
        )}
        <div style={{ display: 'flex', alignItems: 'flex-end', gap: 6, height: 90 }}>
          {ahorroMeses.map((m) => {
            const isCur = m.key === month;
            return (
              <div
                key={m.key}
                onClick={() => onGoFilter && onGoFilter('ahorro', '', m.key)}
                style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 4, cursor: onGoFilter ? 'pointer' : 'default' }}
                title={fmtS(m.total, cur)}
              >
                <div style={{ width: '100%', height: 70, display: 'flex', alignItems: 'flex-end', gap: 2 }}>
                  {ahorroMembers.length > 1 ? (
                    allChartMembers.filter((w) => ahorroMembers.includes(w)).map((who) => {
                      const p = Math.min(100, m.pctByMember[who] ?? 0);
                      const c = colorForMember(who);
                      return (
                        <div key={who} style={{ flex: 1, height: '100%', display: 'flex', alignItems: 'flex-end' }}>
                          <div style={{ width: '100%', height: `${Math.max(4, p)}%`, borderRadius: 3, background: isCur ? c : `${c}66` }} />
                        </div>
                      );
                    })
                  ) : (
                    <div style={{ width: '100%', height: `${Math.max(4, Math.min(100, m.pct ?? 0))}%`, borderRadius: 3, background: isCur ? P.gn : `${P.gn}66` }} />
                  )}
                </div>
                <span style={{ fontSize: 10, fontWeight: isCur ? 700 : 500, color: isCur ? P.gn : P.sb }}>{m.label}</span>
                {ahorroMembers.length > 1 ? (
                  <div style={{ display: 'flex', gap: 4 }}>
                    {allChartMembers.filter((w) => ahorroMembers.includes(w)).map((who) => {
                      const p = m.pctByMember[who];
                      if (p == null) return null;
                      return (
                        <span key={who} style={{ fontSize: 8, fontWeight: 700, color: colorForMember(who) }}>{p}%</span>
                      );
                    })}
                  </div>
                ) : (
                  <span style={{ fontSize: 9, fontWeight: 600, color: P.sb }}>{m.pct != null ? `${m.pct}%` : '—'}</span>
                )}
              </div>
            );
          })}
        </div>
        <div style={{ fontSize: 10, color: P.sb, marginTop: 6, textAlign: 'center' }}>
          % = cuánto de lo que ingresó ese mes se ahorró
        </div>
      </Box>

      <Box>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 4 }}>
          <Lbl>📉 Gasto mes a mes</Lbl>
        </div>
        <div style={{ fontSize: 11, color: P.sb, marginBottom: 12 }}>
          Cuánto de lo que ingresó cada mes se fue en gastos (diarios, recurrentes, cuotas ya facturadas).
        </div>
        {gastoMembers.length > 1 && (
          <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', marginBottom: 10 }}>
            {gastoMembers.map((who) => (
              <div key={who} onClick={() => onGoFilter && onGoFilter('gasto', '', undefined, who)} style={{ display: 'flex', alignItems: 'center', gap: 5, cursor: onGoFilter ? 'pointer' : 'default' }}>
                <span style={{ width: 8, height: 8, borderRadius: '50%', background: colorForMember(who) }} />
                <span style={{ fontSize: 10, color: P.sb, textDecoration: onGoFilter ? 'underline' : 'none' }}>{who}</span>
              </div>
            ))}
          </div>
        )}
        <div style={{ display: 'flex', alignItems: 'flex-end', gap: 6, height: 90 }}>
          {gastoMeses.map((m) => {
            const isCur = m.key === month;
            const over = m.pct != null && m.pct > 100;
            return (
              <div key={m.key} style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 4 }} title={fmtS(m.total, cur)}>
                <div style={{ width: '100%', height: 70, display: 'flex', alignItems: 'flex-end', gap: 2 }}>
                  {gastoMembers.length > 1 ? (
                    allChartMembers.filter((w) => gastoMembers.includes(w)).map((who) => {
                      const p = m.pctByMember[who] ?? 0;
                      const over2 = p > 100;
                      const c = colorForMember(who);
                      return (
                        <div key={who} style={{ flex: 1, height: '100%', display: 'flex', alignItems: 'flex-end' }}>
                          <div style={{ width: '100%', height: `${Math.max(4, Math.min(100, p))}%`, borderRadius: 3, background: over2 ? P.rd : isCur ? c : `${c}66` }} />
                        </div>
                      );
                    })
                  ) : (
                    <div style={{ width: '100%', height: `${Math.max(4, Math.min(100, m.pct ?? 0))}%`, borderRadius: 3, background: over ? P.rd : isCur ? P.am : `${P.am}66` }} />
                  )}
                </div>
                <span style={{ fontSize: 10, fontWeight: isCur ? 700 : 500, color: isCur ? P.tx : P.sb }}>{m.label}</span>
                {gastoMembers.length > 1 ? (
                  <div style={{ display: 'flex', gap: 4 }}>
                    {allChartMembers.filter((w) => gastoMembers.includes(w)).map((who) => {
                      const p = m.pctByMember[who];
                      if (p == null) return null;
                      return (
                        <span key={who} style={{ fontSize: 8, fontWeight: 700, color: p > 100 ? P.rd : colorForMember(who) }}>
                          {p}%
                        </span>
                      );
                    })}
                  </div>
                ) : (
                  <span style={{ fontSize: 9, fontWeight: 600, color: over ? P.rd : P.sb }}>{m.pct != null ? `${m.pct}%` : '—'}</span>
                )}
              </div>
            );
          })}
        </div>
        <div style={{ fontSize: 10, color: P.sb, marginTop: 6, textAlign: 'center' }}>
          % = cuánto de lo que ingresó ese mes se gastó{gastoMembers.length > 1 ? ', por persona' : ''}
        </div>
      </Box>

      <Box style={{ borderColor: `${P.rd}20` }}>
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            marginBottom: 8,
          }}
        >
          <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
            <span>🛡️</span>
            <Lbl>Fondo de emergencia</Lbl>
          </div>
          <button
            onClick={() => setShowEF(!showEF)}
            style={{
              background: P.rb,
              border: `1px solid ${P.rd}18`,
              color: P.rd,
              padding: '4px 10px',
              borderRadius: 8,
              cursor: 'pointer',
              fontSize: 10,
              fontWeight: 500,
            }}
          >
            {showEF ? 'Cerrar' : 'Configurar'}
          </button>
        </div>
        {showEF && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <Lbl>Tu sueldo ({(userName || '').split(' ')[0] || 'vos'})</Lbl>
            <div style={{ display: 'flex', background: P.cd, borderRadius: 12, padding: 3, border: `1px solid ${P.bd}` }}>
              {[['fijo', 'Sueldo fijo'], ['freelance', 'Freelance']].map(([v, l]) => (
                <button
                  key={v}
                  onClick={() => setMyIncomeType(v)}
                  style={{ flex: 1, background: myIncomeType === v ? P.rd : 'transparent', color: myIncomeType === v ? '#fff' : P.sb, border: 'none', padding: '9px 4px', borderRadius: 9, fontSize: 11, fontWeight: 600, cursor: 'pointer' }}
                >
                  {l}
                </button>
              ))}
            </div>
            {incomeTypeEntries.length > 0 && (
              <div style={{ fontSize: 10, color: P.sb }}>
                {incomeTypeEntries.map(([who, v]) => `${who.split(' ')[0]}: ${v === 'fijo' ? 'Sueldo fijo' : 'Freelance'}`).join(' · ')}
              </div>
            )}
            <Lbl>Meta del fondo</Lbl>
            <input
              type="number"
              placeholder="Ej: 1.500.000"
              value={efund.target || ''}
              onChange={(e) => setEfund({ ...efund, target: e.target.value })}
              style={{ ...iS }}
            />
            {efTarget > 0 && (
              <div
                style={{
                  background: P.cd,
                  borderRadius: 10,
                  padding: 12,
                  border: `1px solid ${P.bd}`,
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    marginBottom: 6,
                  }}
                >
                  <span style={{ fontSize: 12, fontWeight: 600 }}>
                    Meta: {fmt(efTarget, cur)}
                  </span>
                </div>
                <Bar
                  pct={efTarget > 0 ? (efSaved / efTarget) * 100 : 0}
                  color={P.rd}
                  h={6}
                />
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    marginTop: 6,
                    fontSize: 11,
                  }}
                >
                  <span style={{ color: P.gn }}>
                    Ahorrado: {fmt(efSaved, cur)}
                  </span>
                </div>
                {savMembers.length > 1 && (
                  <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', marginTop: 4, fontSize: 11, color: P.sb }}>
                    {savMembers.map((w) => (
                      <span key={w}>{w}: <b style={{ color: savByMember[w].efund < 0 ? P.rd : P.tx }}>{fmt(savByMember[w].efund, cur)}</b></span>
                    ))}
                  </div>
                )}
                <button
                  onClick={() => onAdd && onAdd('ahorro', { efund: true })}
                  style={{
                    width: '100%',
                    marginTop: 8,
                    background: P.rb,
                    border: `1px solid ${P.rd}20`,
                    color: P.rd,
                    padding: '10px 12px',
                    borderRadius: 10,
                    cursor: 'pointer',
                    fontSize: 12,
                    fontWeight: 700,
                  }}
                >
                  + Agregar ahorro al fondo
                </button>
              </div>
            )}
          </div>
        )}
        {!showEF && efTarget > 0 && (
          <div>
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                marginBottom: 4,
              }}
            >
              <span style={{ fontSize: 13, fontWeight: 600 }}>
                {fmt(efSaved, cur)}{' '}
                <span style={{ fontSize: 11, color: P.sb, fontWeight: 400 }}>
                  de {fmt(efTarget, cur)}
                </span>
              </span>
            </div>
            <Bar pct={(efSaved / efTarget) * 100} color={P.rd} />
          </div>
        )}
      </Box>

      <TripsBox trips={trips} saveTrips={saveTrips} scopeTx={scopeTx} cur={cur} onAdd={onAdd} onEdit={onEdit} />
    </div>
  );
}

/* ── INVERSIONES (en Metas) ── */
// Cada inversión guarda lo que pusiste (aportes/retiros), los saldos que vas
// anotando a mano y, si crece con tasa (plazo fijo, FCI, cuenta remunerada),
// la TNA vigente desde cada fecha. Viven en el doc del grupo o del usuario,
// campo "investments", igual que los viajes.
const INV_TYPES = [
  { k: 'Plazo fijo', i: '🏦', mode: 'tasa', sub: 'Plazo fijo' },
  { k: 'Cuenta remunerada', i: '💸', mode: 'tasa', sub: 'Fondos' },
  { k: 'FCI', i: '📊', mode: 'tasa', sub: 'Fondos' },
  { k: 'Acciones / CEDEARs', i: '📈', mode: 'manual', sub: 'Acciones' },
  { k: 'Bonos / ONs', i: '📜', mode: 'manual', sub: 'Bonos' },
  { k: 'Cripto', i: '🪙', mode: 'manual', sub: 'Cripto' },
  { k: 'Dólares', i: '💵', mode: 'manual', sub: 'Otros' },
  { k: 'Otro', i: '🎯', mode: 'manual', sub: 'Otros' },
];
const INV_PLATFORMS = ['Cocos', 'Mercado Pago', 'IOL', 'Balanz', 'Ualá', 'Naranja X', 'Banco', 'Binance'];
const invType = (k) => INV_TYPES.find((t) => t.k === k) || INV_TYPES[INV_TYPES.length - 1];
const dayMs = (d) => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10));
const daysBetween = (a, b) => Math.max(0, Math.round((dayMs(b) - dayMs(a)) / 86400000));

// Recorre la historia de la inversión en orden y devuelve cuánto vale hoy.
// Entre fecha y fecha el saldo crece con la TNA vigente (interés diario
// compuesto; 0 si se actualiza a mano). Un saldo anotado a mano pisa la
// estimación de ese día: así se puede "ajustar al saldo real" en cualquier modo.
function invState(inv, today = td(), mep = 0) {
  const ord = { r: 0, m: 1, v: 2 };
  const ev = [
    ...(inv.rates || []).map((r) => ({ d: r.date, t: 'r', tna: r.tna })),
    ...(inv.moves || []).map((m) => ({ d: m.date, t: 'm', ...m })),
    ...(inv.vals || []).map((v) => ({ d: v.date, t: 'v', amt: v.amt })),
  ]
    .filter((e) => e.d && e.d <= today)
    .sort((a, b) => a.d.localeCompare(b.d) || ord[a.t] - ord[b.t]);
  const tasa = inv.mode === 'tasa';
  let bal = 0;
  let tna = 0;
  let last = null;
  let capital = 0;
  let capUsd = 0;
  let usdOk = true;
  let lastTouch = null;
  const grow = (to) => {
    if (last && tasa && tna > 0 && bal > 0) bal *= Math.pow(1 + tna / 36500, daysBetween(last, to));
    last = to;
  };
  ev.forEach((e) => {
    grow(e.d);
    if (e.t === 'r') tna = e.tna;
    if (e.t === 'm') {
      const s = e.kind === 'retiro' ? -1 : 1;
      bal = Math.max(0, bal + s * e.amt);
      capital += s * e.amt;
      if (inv.cur === 'ARS') {
        if (e.fx > 0) capUsd += (s * e.amt) / e.fx;
        else usdOk = false;
      }
      lastTouch = e.d;
    }
    if (e.t === 'v') {
      bal = e.amt;
      lastTouch = e.d;
    }
  });
  grow(today);
  const gain = bal - capital;
  const pct = capital > 0 ? (gain / capital) * 100 : null;
  // Para inversiones en pesos: cuánto rindió medido en dólares (MEP del día
  // de cada aporte vs. MEP de hoy). Es lo que muestra si le ganaste al dólar.
  let usd = null;
  if (inv.cur === 'ARS' && usdOk && capUsd > 0 && mep > 0) {
    const hoyUsd = bal / mep;
    usd = { cap: capUsd, hoy: hoyUsd, pct: ((hoyUsd - capUsd) / capUsd) * 100 };
  }
  return { value: bal, capital, gain, pct, tna, lastTouch, usd };
}

function InvestBox({ investments = [], saveInvestments, cur, onAdd }) {
  const [mep, setMep] = useState(0);
  useEffect(() => {
    // Dólar MEP (bolsa): el que se usa para invertir. Si falla, blue.
    fetch('https://dolarapi.com/v1/dolares/bolsa')
      .then((r) => r.json())
      .then((d) => {
        if (d?.venta > 0) setMep(Math.round(d.venta));
        else throw new Error('sin MEP');
      })
      .catch(() =>
        fetch('https://api.bluelytics.com.ar/v2/latest')
          .then((r) => r.json())
          .then((d) => setMep(Math.round(d.blue?.value_sell) || 0))
          .catch(() => {})
      );
  }, []);
  const today = td();
  const num = (v) => {
    const s = String(v || '').trim();
    // "1.500.000" / "1500,50" / "1500.5"
    if (s.includes(',')) return Number(s.replace(/\./g, '').replace(',', '.')) || 0;
    if (/^\d{1,3}(\.\d{3})+$/.test(s)) return Number(s.replace(/\./g, '')) || 0;
    return Number(s) || 0;
  };
  const iS = { background: P.cd, border: `1px solid ${P.bd}`, color: P.tx, padding: '9px 11px', borderRadius: 10, fontSize: 13, width: '100%', boxSizing: 'border-box' };
  const btnS = (bg, color) => ({ background: bg, color, border: 'none', borderRadius: 10, padding: '9px 12px', fontSize: 12, fontWeight: 700, cursor: 'pointer' });
  const chip = (on) => ({ ...btnS(on ? P.ac : P.cd, on ? '#fff' : P.tx), border: `1px solid ${on ? P.ac : P.bd}`, padding: '6px 10px', fontWeight: 600 });
  const pctTxt = (p) => (p == null ? '' : `${p >= 0 ? '+' : '−'}${Math.abs(p).toLocaleString('es-AR', { maximumFractionDigits: 1 })}%`);
  const gainColor = (g) => (g > 0.5 ? P.gn : g < -0.5 ? P.rd : P.sb);
  const ago = (d) => {
    if (!d) return '';
    const n = daysBetween(d, today);
    return n === 0 ? 'hoy' : n === 1 ? 'ayer' : `hace ${n} días`;
  };
  const dShort = (d) => d.split('-').reverse().join('/');
  const upd = (id, patch) => saveInvestments(investments.map((x) => (x.id === id ? { ...x, ...patch } : x)));

  // ── Nueva inversión ──
  const emptyNew = { name: '', type: 'FCI', platform: '', cur: 'USD', amt: '', date: today, mode: 'tasa', tna: '', now: '', asAhorro: false };
  const [showNew, setShowNew] = useState(false);
  const [nf, setNf] = useState(emptyNew);
  const create = () => {
    const amt = num(nf.amt);
    if (!amt) return notify('Poné cuánto invertiste.', 'error');
    if (nf.mode === 'tasa' && !num(nf.tna)) return notify('Poné la tasa anual (TNA) o elegí "Lo actualizo yo".', 'error');
    const date = nf.date || today;
    const t = invType(nf.type);
    const inv = {
      id: newId(),
      name: nf.name.trim() || `${t.k}${nf.platform ? ' en ' + nf.platform.trim() : ''}`,
      type: nf.type,
      platform: nf.platform.trim(),
      cur: nf.cur,
      mode: nf.mode,
      moves: [{ id: newId(), date, kind: 'aporte', amt, ...(nf.cur === 'ARS' && mep ? { fx: mep } : {}) }],
      vals: nf.mode === 'manual' && num(nf.now) ? [{ id: newId(), date: today, amt: num(nf.now) }] : [],
      rates: nf.mode === 'tasa' ? [{ id: newId(), date, tna: num(nf.tna) }] : [],
      created: today,
    };
    saveInvestments([...investments, inv]);
    if (nf.asAhorro && onAdd) onAdd('ahorro', { cat: 'Inversiones', sub: t.sub, amt, cur: nf.cur, desc: inv.name, date });
    setNf(emptyNew);
    setShowNew(false);
    setOpenId(inv.id);
  };

  // ── Acciones sobre una inversión ──
  const [openId, setOpenId] = useState(null);
  // act = { id, kind: 'val' | 'aporte' | 'retiro' | 'tna' | 'edit' }
  const [act, setAct] = useState(null);
  const [af, setAf] = useState({ amt: '', date: today, asAhorro: false, name: '', platform: '' });
  const [confirmDel, setConfirmDel] = useState(null);
  const openAct = (inv, kind) => {
    setAct({ id: inv.id, kind });
    setAf({ amt: '', date: today, asAhorro: false, name: inv.name, platform: inv.platform || '' });
  };
  const doAct = (inv) => {
    const k = act.kind;
    if (k === 'edit') {
      if (!af.name.trim()) return;
      upd(inv.id, { name: af.name.trim(), platform: af.platform.trim() });
      return setAct(null);
    }
    const v = num(af.amt);
    if (!v) return notify(k === 'tna' ? 'Poné la nueva TNA.' : 'Poné un monto.', 'error');
    const date = af.date || today;
    if (k === 'val') upd(inv.id, { vals: [...(inv.vals || []), { id: newId(), date, amt: v }] });
    if (k === 'tna') upd(inv.id, { rates: [...(inv.rates || []), { id: newId(), date, tna: v }] });
    if (k === 'aporte' || k === 'retiro') {
      upd(inv.id, { moves: [...(inv.moves || []), { id: newId(), date, kind: k, amt: v, ...(inv.cur === 'ARS' && mep ? { fx: mep } : {}) }] });
      if (k === 'aporte' && af.asAhorro && onAdd) onAdd('ahorro', { cat: 'Inversiones', sub: invType(inv.type).sub, amt: v, cur: inv.cur, desc: inv.name, date });
    }
    setAct(null);
  };
  const delEvent = (inv, field, id) => upd(inv.id, { [field]: (inv[field] || []).filter((e) => e.id !== id) });

  // ── Totales ──
  const rows = investments.map((inv) => ({ inv, st: invState(inv, today, mep) }));
  const byCur = {};
  rows.forEach(({ inv, st }) => {
    const c = inv.cur;
    if (!byCur[c]) byCur[c] = { capital: 0, value: 0 };
    byCur[c].capital += st.capital;
    byCur[c].value += st.value;
  });
  const curs = Object.keys(byCur).sort((a, b) => (a === 'USD' ? -1 : 0) - (b === 'USD' ? -1 : 0));
  const totUsd = mep ? curs.reduce((s, c) => s + (c === 'USD' ? byCur[c].value : byCur[c].value / mep), 0) : 0;

  const actForm = (inv) => {
    const k = act.kind;
    const label = {
      val: `¿Cuánto tenés hoy en ${inv.platform || 'esta inversión'}?`,
      aporte: '¿Cuánto pusiste?',
      retiro: '¿Cuánto sacaste?',
      tna: 'Nueva tasa anual (TNA %)',
    }[k];
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, background: P.c2, borderRadius: 12, padding: 12 }}>
        {k === 'edit' ? (
          <>
            <Lbl>Nombre</Lbl>
            <input value={af.name} onChange={(e) => setAf({ ...af, name: e.target.value })} style={iS} />
            <Lbl>Dónde está</Lbl>
            <input value={af.platform} placeholder="Ej: Cocos" onChange={(e) => setAf({ ...af, platform: e.target.value })} style={iS} />
          </>
        ) : (
          <>
            <Lbl>{label}</Lbl>
            <input autoFocus inputMode="decimal" placeholder={k === 'tna' ? 'Ej: 32' : inv.cur === 'USD' ? 'US$' : '$'} value={af.amt} onChange={(e) => setAf({ ...af, amt: e.target.value })} style={iS} />
            {k === 'val' && (
              <div style={{ fontSize: 11, color: P.sb }}>Copiá el saldo que te muestra la app donde invertiste. Con eso calculamos cuánto ganaste.</div>
            )}
            <div>
              <Lbl>{k === 'tna' ? 'Desde' : 'Fecha'}</Lbl>
              <input type="date" value={af.date} max={today} onChange={(e) => setAf({ ...af, date: e.target.value })} style={iS} />
            </div>
            {k === 'aporte' && onAdd && (
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: P.tx, cursor: 'pointer' }}>
                <input type="checkbox" checked={af.asAhorro} onChange={(e) => setAf({ ...af, asAhorro: e.target.checked })} />
                También anotarlo como ahorro en mis movimientos
              </label>
            )}
          </>
        )}
        <div style={{ display: 'flex', gap: 8 }}>
          <button type="button" onClick={() => setAct(null)} style={{ ...btnS(P.cd, P.tx), border: `1px solid ${P.bd}`, flex: 1 }}>Cancelar</button>
          <button type="button" onClick={() => doAct(inv)} style={{ ...btnS(P.ac, '#fff'), flex: 2 }}>Guardar</button>
        </div>
      </div>
    );
  };

  const history = (inv) => {
    const items = [
      ...(inv.moves || []).map((m) => ({ ...m, field: 'moves', txt: m.kind === 'retiro' ? `Sacaste ${fmt(m.amt, inv.cur)}` : `Pusiste ${fmt(m.amt, inv.cur)}`, color: m.kind === 'retiro' ? P.rd : P.tx })),
      ...(inv.vals || []).map((v) => ({ ...v, field: 'vals', txt: `Saldo: ${fmt(v.amt, inv.cur)}`, color: P.ac })),
      ...(inv.rates || []).map((r) => ({ ...r, field: 'rates', txt: `Tasa ${r.tna}% anual`, color: P.sb })),
    ].sort((a, b) => b.date.localeCompare(a.date) || (b.field === 'vals') - (a.field === 'vals'));
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
        <Lbl>Historial</Lbl>
        {items.map((e) => (
          <div key={e.id} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, padding: '6px 0', borderBottom: `1px solid ${P.bd}` }}>
            <span style={{ color: P.sb, width: 70, flexShrink: 0 }}>{dShort(e.date)}</span>
            <span style={{ flex: 1, color: e.color, fontWeight: 600 }}>{e.txt}</span>
            {/* El primer aporte no se borra: es la base de la inversión */}
            {!(e.field === 'moves' && inv.moves.length === 1) && !(e.field === 'rates' && inv.rates.length === 1) && (
              <span onClick={() => delEvent(inv, e.field, e.id)} title="Borrar" style={{ color: P.sb, cursor: 'pointer', padding: '0 4px' }}>✕</span>
            )}
          </div>
        ))}
      </div>
    );
  };

  return (
    <Box>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 4 }}>
        <Lbl>📈 Mis inversiones</Lbl>
        <span onClick={() => setShowNew((v) => !v)} style={{ fontSize: 12, fontWeight: 700, color: P.ac, cursor: 'pointer' }}>
          {showNew ? 'Cancelar' : '+ Nueva inversión'}
        </span>
      </div>
      <div style={{ fontSize: 11, color: P.sb, marginBottom: 12 }}>
        Anotá cuánto pusiste y dónde. Cada tanto actualizás el saldo (o ponés la tasa) y te mostramos cuánto ganaste.
      </div>

      {/* Resumen total */}
      {rows.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 12 }}>
          {curs.map((c) => {
            const t = byCur[c];
            const g = t.value - t.capital;
            return (
              <div key={c} style={{ background: P.c2, borderRadius: 14, padding: 14 }}>
                <div style={{ fontSize: 11, color: P.sb, fontWeight: 600 }}>Hoy tenés {c === 'USD' ? 'en dólares' : 'en pesos'}</div>
                <div style={{ fontSize: 24, fontWeight: 800, color: P.tx, fontVariantNumeric: 'tabular-nums', margin: '2px 0' }}>{fmt(t.value, c)}</div>
                <div style={{ fontSize: 12, color: P.sb }}>
                  Pusiste {fmt(t.capital, c)} ·{' '}
                  <b style={{ color: gainColor(g) }}>
                    {g >= 0 ? 'ganaste' : 'perdiste'} {fmt(g, c)} {t.capital > 0 ? `(${pctTxt((g / t.capital) * 100)})` : ''}
                  </b>
                </div>
              </div>
            );
          })}
          {curs.length > 1 && totUsd > 0 && (
            <div style={{ fontSize: 12, color: P.sb, textAlign: 'center' }}>
              Todo junto ≈ <b style={{ color: P.tx }}>{fmt(totUsd, 'USD')}</b> (dólar MEP {fmt(mep, 'ARS')})
            </div>
          )}
        </div>
      )}

      {/* Formulario nueva inversión */}
      {showNew && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10, background: P.c2, borderRadius: 12, padding: 12, marginBottom: 12 }}>
          <div>
            <Lbl>¿En qué invertiste?</Lbl>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 4 }}>
              {INV_TYPES.map((t) => (
                <button key={t.k} type="button" onClick={() => setNf({ ...nf, type: t.k, mode: t.mode, cur: t.k === 'Dólares' ? 'USD' : nf.cur })} style={chip(nf.type === t.k)}>
                  {t.i} {t.k}
                </button>
              ))}
            </div>
          </div>
          <div>
            <Lbl>¿Dónde?</Lbl>
            <input placeholder="Ej: Cocos" value={nf.platform} onChange={(e) => setNf({ ...nf, platform: e.target.value })} style={iS} />
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 6 }}>
              {INV_PLATFORMS.map((p) => (
                <span key={p} onClick={() => setNf({ ...nf, platform: p })} style={{ fontSize: 11, padding: '4px 9px', borderRadius: 20, cursor: 'pointer', background: nf.platform === p ? P.ab : P.cd, color: nf.platform === p ? P.ac : P.sb, border: `1px solid ${P.bd}` }}>
                  {p}
                </span>
              ))}
            </div>
          </div>
          <div>
            <Lbl>¿En qué moneda?</Lbl>
            <div style={{ display: 'flex', gap: 6, marginTop: 4 }}>
              {['USD', 'ARS'].map((c) => (
                <button key={c} type="button" onClick={() => setNf({ ...nf, cur: c })} style={{ ...chip(nf.cur === c), flex: 1 }}>
                  {c === 'USD' ? '💵 Dólares' : '🇦🇷 Pesos'}
                </button>
              ))}
            </div>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <div style={{ flex: 3 }}>
              <Lbl>¿Cuánto pusiste?</Lbl>
              <input inputMode="decimal" placeholder={nf.cur === 'USD' ? 'US$' : '$'} value={nf.amt} onChange={(e) => setNf({ ...nf, amt: e.target.value })} style={iS} />
            </div>
            <div style={{ flex: 2 }}>
              <Lbl>¿Cuándo?</Lbl>
              <input type="date" value={nf.date} max={today} onChange={(e) => setNf({ ...nf, date: e.target.value })} style={iS} />
            </div>
          </div>
          <div>
            <Lbl>¿Cómo se actualiza cuánto tenés?</Lbl>
            <div style={{ display: 'flex', gap: 6, marginTop: 4 }}>
              <button type="button" onClick={() => setNf({ ...nf, mode: 'manual' })} style={{ ...chip(nf.mode === 'manual'), flex: 1 }}>✍️ Lo actualizo yo</button>
              <button type="button" onClick={() => setNf({ ...nf, mode: 'tasa' })} style={{ ...chip(nf.mode === 'tasa'), flex: 1 }}>⏱️ Crece con una tasa</button>
            </div>
            <div style={{ fontSize: 11, color: P.sb, marginTop: 6 }}>
              {nf.mode === 'tasa'
                ? 'Para plazo fijo, FCI o cuenta remunerada: ponés la TNA y la app suma el interés todos los días.'
                : 'Para acciones, cripto o lo que cambie de valor: cada tanto anotás el saldo que ves en la app donde invertiste.'}
            </div>
          </div>
          {nf.mode === 'tasa' ? (
            <div>
              <Lbl>Tasa anual (TNA %)</Lbl>
              <input inputMode="decimal" placeholder="Ej: 32" value={nf.tna} onChange={(e) => setNf({ ...nf, tna: e.target.value })} style={iS} />
            </div>
          ) : (
            nf.date < today && (
              <div>
                <Lbl>¿Cuánto tenés hoy? (opcional)</Lbl>
                <input inputMode="decimal" placeholder="Si no sabés, dejalo vacío" value={nf.now} onChange={(e) => setNf({ ...nf, now: e.target.value })} style={iS} />
              </div>
            )
          )}
          <div>
            <Lbl>Nombre (opcional)</Lbl>
            <input placeholder={`Ej: ${invType(nf.type).k}${nf.platform ? ' en ' + nf.platform : ''}`} value={nf.name} onChange={(e) => setNf({ ...nf, name: e.target.value })} style={iS} />
          </div>
          {onAdd && (
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: P.tx, cursor: 'pointer' }}>
              <input type="checkbox" checked={nf.asAhorro} onChange={(e) => setNf({ ...nf, asAhorro: e.target.checked })} />
              También anotarlo como ahorro en mis movimientos
            </label>
          )}
          <button type="button" onClick={create} style={btnS(P.ac, '#fff')}>Guardar inversión</button>
        </div>
      )}

      {!rows.length && !showNew && (
        <div style={{ fontSize: 12, color: P.sb }}>Todavía no cargaste inversiones. Tocá "+ Nueva inversión".</div>
      )}

      {/* Lista */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        {rows.map(({ inv, st }) => {
          const open = openId === inv.id;
          const t = invType(inv.type);
          const stale = inv.mode === 'manual' && st.lastTouch && daysBetween(st.lastTouch, today) > 30;
          return (
            <div key={inv.id} style={{ border: `1px solid ${P.bd}`, borderRadius: 14, overflow: 'hidden' }}>
              <div onClick={() => { setOpenId(open ? null : inv.id); setAct(null); setConfirmDel(null); }} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: 12, cursor: 'pointer' }}>
                <span style={{ fontSize: 20 }}>{t.i}</span>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 13, fontWeight: 700, color: P.tx, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{inv.name}</div>
                  <div style={{ fontSize: 11, color: stale ? P.am : P.sb }}>
                    {inv.mode === 'tasa' ? `TNA ${st.tna}% · se actualiza sola` : stale ? `⚠️ Actualizado ${ago(st.lastTouch)}` : `Actualizado ${ago(st.lastTouch)}`}
                  </div>
                </div>
                <div style={{ textAlign: 'right' }}>
                  <div style={{ fontSize: 14, fontWeight: 800, color: P.tx, fontVariantNumeric: 'tabular-nums' }}>{fmt(st.value, inv.cur)}</div>
                  <div style={{ fontSize: 11, fontWeight: 700, color: gainColor(st.gain) }}>
                    {st.gain >= 0 ? '+' : '−'}{fmt(st.gain, inv.cur)} {pctTxt(st.pct)}
                  </div>
                </div>
              </div>

              {open && (
                <div style={{ padding: '0 12px 12px', display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <div style={{ display: 'flex', gap: 8, fontSize: 12 }}>
                    <div style={{ flex: 1, background: P.c2, borderRadius: 10, padding: 10 }}>
                      <div style={{ color: P.sb, fontSize: 11 }}>Pusiste</div>
                      <b style={{ color: P.tx }}>{fmt(st.capital, inv.cur)}</b>
                    </div>
                    <div style={{ flex: 1, background: P.c2, borderRadius: 10, padding: 10 }}>
                      <div style={{ color: P.sb, fontSize: 11 }}>Hoy vale</div>
                      <b style={{ color: P.tx }}>{fmt(st.value, inv.cur)}</b>
                    </div>
                    <div style={{ flex: 1, background: P.c2, borderRadius: 10, padding: 10 }}>
                      <div style={{ color: P.sb, fontSize: 11 }}>{st.gain >= 0 ? 'Ganaste' : 'Perdiste'}</div>
                      <b style={{ color: gainColor(st.gain) }}>{fmt(st.gain, inv.cur)}</b>
                    </div>
                  </div>
                  {st.usd && (
                    <div style={{ fontSize: 12, color: P.sb, background: P.c2, borderRadius: 10, padding: 10 }}>
                      💵 Medido en dólares: pusiste ≈ {fmt(st.usd.cap, 'USD')} y hoy son ≈ {fmt(st.usd.hoy, 'USD')}{' '}
                      <b style={{ color: gainColor(st.usd.hoy - st.usd.cap) }}>({pctTxt(st.usd.pct)})</b>.{' '}
                      {st.usd.pct >= 0 ? 'Le estás ganando al dólar.' : 'Por ahora el dólar subió más que tu inversión.'}
                    </div>
                  )}
                  {inv.mode === 'tasa' && (
                    <div style={{ fontSize: 11, color: P.sb }}>
                      Es una estimación con la TNA. Si querés que coincida exacto, tocá "Actualizar saldo" y poné lo que ves en {inv.platform || 'tu cuenta'}.
                    </div>
                  )}

                  {act?.id === inv.id ? (
                    actForm(inv)
                  ) : (
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      <button type="button" onClick={() => openAct(inv, 'val')} style={{ ...btnS(P.ac, '#fff'), flex: '1 1 100%' }}>🔄 Actualizar saldo</button>
                      <button type="button" onClick={() => openAct(inv, 'aporte')} style={{ ...btnS(P.gb, P.gn), flex: 1 }}>+ Puse más</button>
                      <button type="button" onClick={() => openAct(inv, 'retiro')} style={{ ...btnS(P.rb, P.rd), flex: 1 }}>− Saqué</button>
                      {inv.mode === 'tasa' && (
                        <button type="button" onClick={() => openAct(inv, 'tna')} style={{ ...btnS(P.c2, P.tx), flex: 1 }}>Cambió la tasa</button>
                      )}
                    </div>
                  )}

                  {history(inv)}

                  <div style={{ display: 'flex', gap: 14, justifyContent: 'flex-end', fontSize: 12 }}>
                    <span onClick={() => openAct(inv, 'edit')} style={{ color: P.ac, cursor: 'pointer', fontWeight: 600 }}>Editar</span>
                    {confirmDel === inv.id ? (
                      <span style={{ color: P.rd, fontWeight: 600 }}>
                        ¿Borrar esta inversión?{' '}
                        <span onClick={() => { saveInvestments(investments.filter((x) => x.id !== inv.id)); setConfirmDel(null); setOpenId(null); }} style={{ cursor: 'pointer', textDecoration: 'underline' }}>Sí</span>{' '}
                        · <span onClick={() => setConfirmDel(null)} style={{ cursor: 'pointer', color: P.sb }}>No</span>
                      </span>
                    ) : (
                      <span onClick={() => setConfirmDel(inv.id)} style={{ color: P.rd, cursor: 'pointer', fontWeight: 600 }}>Borrar</span>
                    )}
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </Box>
  );
}

/* ── VIAJES (en Metas) ── */
// Monedas para cargar gastos de un viaje; se convierten a la moneda del
// espacio con la cotización del viaje (editable en cada gasto)
const TRIP_CURS = ['ARS', 'USD', 'BRL', 'EUR', 'CLP', 'UYU'];
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

// Viajes compartidos: presupuesto, ahorro para el viaje, anotador de gastos
// planeados (se pasan a gasto real con "Ya lo pagué") y gastos del viaje.
// Los viajes viven en el doc del grupo (o del usuario) en el campo "trips".
function TripsBox({ trips = [], saveTrips, scopeTx = [], cur, onAdd, onEdit }) {
  const [showNew, setShowNew] = useState(false);
  const [openId, setOpenId] = useState(null);
  const emptyForm = { name: '', start: '', end: '', budget: '', fxCur: cur, fxRate: '' };
  const [nf, setNf] = useState(emptyForm);
  // Edición del viaje (nombre, fechas, presupuesto, moneda)
  const [editId, setEditId] = useState(null);
  const [ef, setEf] = useState(emptyForm);
  const [item, setItem] = useState({ name: '', amt: '' });
  // Edición / borrado de ítems del anotador
  const [editItem, setEditItem] = useState(null);
  const [confirmItem, setConfirmItem] = useState(null);
  const [confirmDel, setConfirmDel] = useState(null);
  const [closingId, setClosingId] = useState(null);
  const [usdVenta, setUsdVenta] = useState(0);
  useEffect(() => {
    fetch('https://api.bluelytics.com.ar/v2/latest')
      .then((r) => r.json())
      .then((d) => setUsdVenta(Math.round(d.oficial?.value_sell) || 0))
      .catch(() => {});
  }, []);
  const num = (v) => Number(String(v || '').replace(/\./g, '').replace(',', '.')) || 0;
  // Cotización: acepta "0.18" o "0,18" (num() tomaría el punto como de miles)
  const numRate = (v) => (String(v || '').includes(',') ? num(v) : Number(v) || 0);
  const iS = { background: P.cd, border: `1px solid ${P.bd}`, color: P.tx, padding: '9px 11px', borderRadius: 10, fontSize: 13, width: '100%', boxSizing: 'border-box' };
  const btnS = (bg, color) => ({ background: bg, color, border: 'none', borderRadius: 10, padding: '9px 12px', fontSize: 12, fontWeight: 700, cursor: 'pointer' });
  const upd = (id, patch) => saveTrips(trips.map((t) => (t.id === id ? { ...t, ...patch } : t)));
  const curName = (c) => (c === 'USD' ? 'US$' : 'pesos');

  // Monto de un movimiento en la moneda del viaje. Los gastos cargados en otra
  // moneda se convierten (cotización del viaje o dólar oficial); null si no se puede.
  const inTc = (x, t, tc) => {
    if (x.cur === tc) return x.amt;
    if (t.fxCur && x.cur === t.fxCur && t.fxRate) return x.amt * t.fxRate;
    const usd = usdVenta || 1200;
    if (x.cur === 'USD' && tc === 'ARS') return x.amt * usd;
    if (x.cur === 'ARS' && tc === 'USD') return x.amt / usd;
    return null;
  };

  const fromForm = (f, base) => {
    const foreign = f.fxCur !== base;
    return {
      name: f.name.trim(),
      start: f.start || '',
      end: f.end || '',
      budget: num(f.budget),
      fxCur: foreign ? f.fxCur : '',
      fxRate: foreign ? numRate(f.fxRate) : 0,
    };
  };

  const create = () => {
    if (!nf.name.trim()) return;
    const t = { id: newId(), ...fromForm(nf, cur), cur, plan: [], closed: false };
    saveTrips([...trips, t]);
    setNf(emptyForm);
    setShowNew(false);
    setOpenId(t.id);
  };

  const startEdit = (t) => {
    setEditId(t.id);
    setEf({
      name: t.name,
      start: t.start || '',
      end: t.end || '',
      budget: t.budget ? String(t.budget) : '',
      fxCur: t.fxCur || t.cur || cur,
      fxRate: t.fxRate ? String(t.fxRate).replace('.', ',') : '',
    });
  };
  const saveEdit = (t) => {
    if (!ef.name.trim()) return;
    upd(t.id, fromForm(ef, t.cur || cur));
    setEditId(null);
  };

  // Formulario de viaje (crear y editar)
  const tripForm = (f, setF, base, label, onSave, onCancel) => (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8, background: P.c2, borderRadius: 12, padding: 12, marginBottom: 12 }}>
      <input placeholder="Nombre (ej: Vacaciones Brasil)" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} style={iS} />
      <div style={{ display: 'flex', gap: 8 }}>
        <div style={{ flex: 1 }}><Lbl>Desde</Lbl><input type="date" value={f.start} onChange={(e) => setF({ ...f, start: e.target.value })} style={iS} /></div>
        <div style={{ flex: 1 }}><Lbl>Hasta</Lbl><input type="date" value={f.end} onChange={(e) => setF({ ...f, end: e.target.value })} style={iS} /></div>
      </div>
      <input inputMode="decimal" placeholder={`Presupuesto total en ${curName(base)} (opcional)`} value={f.budget} onChange={(e) => setF({ ...f, budget: e.target.value })} style={iS} />
      <div>
        <Lbl>¿En qué moneda vas a gastar allá?</Lbl>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 4 }}>
          {TRIP_CURS.map((c) => (
            <button key={c} type="button" onClick={() => setF({ ...f, fxCur: c })} style={{ ...btnS(f.fxCur === c ? P.ac : P.cd, f.fxCur === c ? '#fff' : P.tx), border: `1px solid ${f.fxCur === c ? P.ac : P.bd}`, padding: '6px 10px' }}>
              {c}
            </button>
          ))}
        </div>
      </div>
      {f.fxCur !== base && (
        <input inputMode="decimal" placeholder={`Cotización: 1 ${f.fxCur} = ¿cuántos ${curName(base)}?`} value={f.fxRate} onChange={(e) => setF({ ...f, fxRate: e.target.value })} style={iS} />
      )}
      <div style={{ display: 'flex', gap: 8 }}>
        {onCancel && <button type="button" onClick={onCancel} style={{ ...btnS(P.cd, P.tx), border: `1px solid ${P.bd}`, flex: 1 }}>Cancelar</button>}
        <button type="button" onClick={onSave} style={{ ...btnS(P.ac, '#fff'), flex: 2 }}>{label}</button>
      </div>
    </div>
  );

  const sorted = [...trips].sort((a, b) =>
    a.closed === b.closed ? String(a.start).localeCompare(String(b.start)) : a.closed ? 1 : -1
  );

  return (
    <Box>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 4 }}>
        <Lbl>✈️ Viajes</Lbl>
        <span onClick={() => setShowNew((v) => !v)} style={{ fontSize: 12, fontWeight: 700, color: P.ac, cursor: 'pointer' }}>
          {showNew ? 'Cancelar' : '+ Nuevo viaje'}
        </span>
      </div>
      <div style={{ fontSize: 11, color: P.sb, marginBottom: 12 }}>
        Anotá lo que pensás gastar, juntá plata para el viaje y cargá los gastos en la moneda del lugar.
      </div>

      {showNew && tripForm(nf, setNf, cur, 'Crear viaje', create)}

      {!sorted.length && !showNew && (
        <div style={{ fontSize: 12, color: P.sb }}>Todavía no hay viajes. Tocá "+ Nuevo viaje".</div>
      )}

      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        {sorted.map((t) => {
          const tc = t.cur || cur;
          const txT = scopeTx
            .filter((x) => x.trip === t.id && !x.pending)
            .map((x) => ({ ...x, v: inTc(x, t, tc) }));
          const gastos = txT.filter((x) => x.type === 'gasto').sort((a, b) => String(b.date).localeCompare(String(a.date)));
          const ahorros = txT.filter((x) => x.type === 'ahorro');
          const sinConvertir = txT.filter((x) => x.v == null);
          const sum = (arr) => arr.reduce((s, x) => s + (x.v || 0), 0);
          const gastado = sum(gastos);
          const ahorrado = sum(ahorros);
          // Lo que se pagó con ahorros y lo que sobra del ahorro del viaje
          const usadoAhorro = sum(gastos.filter((x) => x.fromSav));
          const sobra = ahorrado - usadoAhorro;
          const plan = t.plan || [];
          const planeado = plan.reduce((s, p) => s + (p.amt || 0), 0);
          const meta = t.budget || planeado;
          const paidOf = (p) => sum(gastos.filter((x) => x.planItem === p.id));
          const isDone = (p, paid) => paid > 0 && (!p.amt || paid >= p.amt - 0.5);
          const faltaPagar = plan.reduce((s, p) => s + Math.max(0, (p.amt || 0) - paidOf(p)), 0);
          const who = (x) => x.member || x.createdByName || 'Vos';
          const byWho = {};
          gastos.forEach((x) => (byWho[who(x)] = (byWho[who(x)] || 0) + (x.v || 0)));
          // Sobrante del ahorro del viaje por persona (los ahorros son de cada uno)
          const sobraWho = {};
          ahorros.forEach((x) => (sobraWho[who(x)] = (sobraWho[who(x)] || 0) + (x.v || 0)));
          gastos.filter((x) => x.fromSav).forEach((x) => (sobraWho[who(x)] = (sobraWho[who(x)] || 0) - (x.v || 0)));
          // Si queda ahorro del viaje, los gastos nuevos se precargan como pagados con ahorro
          const baseGasto = () => ({ trip: t.id, cat: TRIP_CAT, sub: '', cur: tc, ...(sobra > 0 ? { fromSav: 'general' } : {}) });
          // En qué se fue la plata del viaje (Pasajes, Alojamiento, ...)
          const bySub = {};
          gastos.forEach((x) => {
            const k = x.cat === TRIP_CAT ? x.sub || 'Otros' : 'Otros';
            bySub[k] = (bySub[k] || 0) + (x.v || 0);
          });
          const open = openId === t.id;
          const fechas = [t.start, t.end].filter(Boolean).map((d) => d.split('-').reverse().slice(0, 2).join('/')).join(' → ');

          const resumen = (
            <div style={{ background: P.cd, border: `1px solid ${P.bd}`, borderRadius: 12, padding: 12, fontSize: 12, color: P.tx, display: 'flex', flexDirection: 'column', gap: 4 }}>
              <b>🧾 Resumen del viaje</b>
              {meta > 0 && (
                <span>
                  Presupuesto {fmt(meta, tc)} · gastaste {fmt(gastado, tc)}{' '}
                  <b style={{ color: gastado > meta ? P.rd : P.gn }}>
                    ({gastado > meta ? `te pasaste ${fmt(gastado - meta, tc)}` : `te sobró ${fmt(meta - gastado, tc)}`})
                  </b>
                </span>
              )}
              {ahorrado > 0 && (
                <>
                  <span>Ahorraste {fmt(ahorrado, tc)} para el viaje y usaste {fmt(usadoAhorro, tc)} de ese ahorro.</span>
                  {sobra > 0 ? (
                    <span>
                      Sobraron <b style={{ color: P.gn }}>{fmt(sobra, tc)}</b>: siguen en tu ahorro general, disponibles para otra meta o para pagar otro gasto.
                    </span>
                  ) : sobra < 0 ? (
                    <span>Usaste <b style={{ color: P.rd }}>{fmt(-sobra, tc)}</b> de ahorro más de lo que juntaste para el viaje.</span>
                  ) : (
                    <span>Usaste justo lo que ahorraste. 👌</span>
                  )}
                  {Object.keys(sobraWho).length > 1 && (
                    <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', fontSize: 11, color: P.sb }}>
                      {Object.entries(sobraWho).map(([w, a]) => (
                        <span key={w}>👤 {w.split(' ')[0]}: <b style={{ color: a < 0 ? P.rd : P.tx }}>{fmt(a, tc)}</b></span>
                      ))}
                    </div>
                  )}
                  {sobra > 0 && usadoAhorro < gastado && (
                    <span style={{ fontSize: 11, color: P.sb }}>
                      Algunos gastos del viaje no se marcaron como pagados con ahorro y bajaron el balance del mes. Si querés, abrilos y activá "¿Lo pagás con ahorros?".
                    </span>
                  )}
                </>
              )}
            </div>
          );

          return (
            <div key={t.id} style={{ background: P.c2, borderRadius: 14, padding: '12px 14px', opacity: t.closed ? 0.7 : 1 }}>
              <div onClick={() => { setOpenId(open ? null : t.id); setItem({ name: '', amt: '' }); setEditItem(null); setConfirmItem(null); setEditId(null); setClosingId(null); }} style={{ cursor: 'pointer' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 8 }}>
                  <span style={{ fontSize: 14, fontWeight: 700, color: P.tx }}>
                    ✈️ {t.name} {t.closed && <span style={{ fontSize: 10, color: P.sb }}>· terminado</span>}
                  </span>
                  <span style={{ fontSize: 10, color: P.sb, whiteSpace: 'nowrap' }}>{fechas} {open ? '▲' : '▼'}</span>
                </div>
                <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', fontSize: 11, color: P.sb, margin: '6px 0' }}>
                  {meta > 0 && <span>Presupuesto <b style={{ color: P.tx }}>{fmt(meta, tc)}</b></span>}
                  <span>Ahorrado <b style={{ color: P.gn }}>{fmt(ahorrado, tc)}</b></span>
                  <span>Gastado <b style={{ color: P.rd }}>{fmt(gastado, tc)}</b></span>
                  {t.closed && sobra > 0 && <span>Sobró <b style={{ color: P.gn }}>{fmt(sobra, tc)}</b></span>}
                </div>
                {meta > 0 && (
                  <>
                    <Bar pct={Math.min(100, (ahorrado / meta) * 100)} color={P.gn} h={5} />
                    <div style={{ height: 4 }} />
                    <Bar pct={Math.min(100, (gastado / meta) * 100)} color={gastado > meta ? P.rd : P.am} h={5} />
                  </>
                )}
              </div>

              {open && (
                <div style={{ marginTop: 12, display: 'flex', flexDirection: 'column', gap: 12 }}>
                  {t.closed && resumen}
                  {!t.closed && (
                    <div style={{ display: 'flex', gap: 8 }}>
                      <button type="button" onClick={() => onAdd && onAdd('gasto', baseGasto())} style={{ ...btnS(P.rd, '#fff'), flex: 1 }}>+ Gasto del viaje</button>
                      <button type="button" onClick={() => onAdd && onAdd('ahorro', { trip: t.id, cat: 'Reserva', sub: 'Meta', desc: 'Viaje ' + t.name, cur: tc })} style={{ ...btnS(P.gn, '#fff'), flex: 1 }}>+ Ahorrar para el viaje</button>
                    </div>
                  )}
                  {!t.closed && meta > 0 && ahorrado < meta && (
                    <div style={{ fontSize: 11, color: P.sb }}>Te falta ahorrar <b style={{ color: P.tx }}>{fmt(meta - ahorrado, tc)}</b>.</div>
                  )}

                  {/* Anotador */}
                  <div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, marginBottom: 6 }}>
                      <Lbl>📝 Anotador</Lbl>
                      {plan.length > 0 && <span style={{ fontSize: 10, color: P.sb }}>Planeado {fmt(planeado, tc)} · falta pagar {fmt(faltaPagar, tc)}</span>}
                    </div>
                    {plan.map((p) => {
                      const paid = paidOf(p);
                      const done = isDone(p, paid);
                      if (editItem && editItem.id === p.id) {
                        const saveItem = () => {
                          if (!editItem.name.trim()) return;
                          upd(t.id, { plan: plan.map((x) => (x.id === p.id ? { ...x, name: editItem.name.trim(), amt: num(editItem.amt) } : x)) });
                          setEditItem(null);
                        };
                        return (
                          <div key={p.id} style={{ display: 'flex', gap: 6, padding: '7px 0', borderTop: `1px solid ${P.bd}` }}>
                            <input value={editItem.name} onChange={(e) => setEditItem({ ...editItem, name: e.target.value })} style={{ ...iS, flex: 2 }} />
                            <input inputMode="decimal" value={editItem.amt} onChange={(e) => setEditItem({ ...editItem, amt: e.target.value })} style={{ ...iS, flex: 1 }} />
                            <button type="button" onClick={saveItem} style={btnS(P.ac, '#fff')}>✓</button>
                            <button type="button" onClick={() => setEditItem(null)} style={{ ...btnS(P.cd, P.sb), border: `1px solid ${P.bd}` }}>×</button>
                          </div>
                        );
                      }
                      return (
                        <div key={p.id} style={{ padding: '7px 0', borderTop: `1px solid ${P.bd}` }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                            <span
                              onClick={() => { setEditItem({ id: p.id, name: p.name, amt: p.amt ? String(p.amt) : '' }); setConfirmItem(null); }}
                              title="Tocá para editar"
                              style={{ flex: 1, fontSize: 13, color: P.tx, textDecoration: done ? 'line-through' : 'none', cursor: 'pointer' }}
                            >
                              {done ? '✅ ' : ''}{p.name} <span style={{ fontSize: 10, color: P.sb }}>✏️</span>
                            </span>
                            <span style={{ fontSize: 12, color: P.sb, whiteSpace: 'nowrap' }}>
                              {done || !paid ? fmt(paid || p.amt || 0, tc) : `${fmt(paid, tc)} de ${fmt(p.amt, tc)}`}
                            </span>
                            {!done && !t.closed && (
                              <button
                                type="button"
                                onClick={() => onAdd && onAdd('gasto', { ...baseGasto(), planItem: p.id, desc: p.name, amt: p.amt ? Math.round(Math.max(0, p.amt - paid)) || undefined : undefined })}
                                style={{ ...btnS(P.cd, P.ac), border: `1px solid ${P.bd}`, padding: '5px 8px', fontSize: 11, whiteSpace: 'nowrap' }}
                              >
                                {paid ? 'Pagar resto' : 'Ya lo pagué'}
                              </button>
                            )}
                            <span onClick={() => setConfirmItem(confirmItem === p.id ? null : p.id)} style={{ color: P.sb, cursor: 'pointer', fontSize: 14 }}>×</span>
                          </div>
                          {!done && paid > 0 && (
                            <div style={{ fontSize: 10, color: P.sb, marginTop: 2 }}>Falta pagar {fmt(Math.max(0, p.amt - paid), tc)}</div>
                          )}
                          {confirmItem === p.id && (
                            <div style={{ fontSize: 11, marginTop: 4 }}>
                              ¿Borrar "{p.name}" del anotador?{' '}
                              <span onClick={() => { upd(t.id, { plan: plan.filter((x) => x.id !== p.id) }); setConfirmItem(null); }} style={{ color: P.rd, cursor: 'pointer', fontWeight: 700 }}>Sí, borrar</span>
                              {' · '}
                              <span onClick={() => setConfirmItem(null)} style={{ color: P.sb, cursor: 'pointer' }}>No</span>
                              {paid > 0 && <div style={{ fontSize: 10, color: P.sb }}>Lo que ya pagaste queda como gasto del viaje.</div>}
                            </div>
                          )}
                        </div>
                      );
                    })}
                    {!t.closed && (
                      <>
                        <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
                          <input placeholder="Ej: Pasajes" value={item.name} onChange={(e) => setItem({ ...item, name: e.target.value })} style={{ ...iS, flex: 2 }} />
                          <input inputMode="decimal" placeholder="$" value={item.amt} onChange={(e) => setItem({ ...item, amt: e.target.value })} style={{ ...iS, flex: 1 }} />
                          <button
                            type="button"
                            onClick={() => {
                              if (!item.name.trim()) return;
                              upd(t.id, { plan: [...plan, { id: newId(), name: item.name.trim(), amt: num(item.amt) }] });
                              setItem({ name: '', amt: '' });
                            }}
                            style={btnS(P.ac, '#fff')}
                          >
                            +
                          </button>
                        </div>
                        {plan.length > 0 && (
                          <div style={{ fontSize: 10, color: P.sb, marginTop: 4 }}>
                            Tocá un ítem para editarlo. En "Ya lo pagué" podés poner solo una parte (ej: la seña) y pagar el resto después.
                          </div>
                        )}
                      </>
                    )}
                  </div>

                  {/* Gastos del viaje */}
                  {gastos.length > 0 && (
                    <div>
                      <Lbl>💸 Gastos del viaje</Lbl>
                      {Object.keys(bySub).length > 1 && (
                        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', margin: '4px 0 6px' }}>
                          {Object.entries(bySub).sort((a, b) => b[1] - a[1]).map(([k, a]) => (
                            <span key={k} style={{ fontSize: 11, color: P.sb, background: P.cd, border: `1px solid ${P.bd}`, borderRadius: 8, padding: '3px 8px' }}>
                              {k} <b style={{ color: P.tx }}>{fmt(a, tc)}</b>
                            </span>
                          ))}
                        </div>
                      )}
                      {Object.keys(byWho).length > 1 && (
                        <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', fontSize: 11, color: P.sb, margin: '4px 0 6px' }}>
                          {Object.entries(byWho).map(([w, a]) => (
                            <span key={w}>👤 {w.split(' ')[0]}: <b style={{ color: P.tx }}>{fmt(a, tc)}</b></span>
                          ))}
                        </div>
                      )}
                      {gastos.map((x) => (
                        <div key={x.id} onClick={() => onEdit && onEdit(x)} style={{ display: 'flex', justifyContent: 'space-between', gap: 8, padding: '7px 0', borderTop: `1px solid ${P.bd}`, cursor: onEdit ? 'pointer' : 'default' }}>
                          <span style={{ fontSize: 12, color: P.tx, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {x.desc || x.sub || x.cat}
                            <span style={{ color: P.sb, fontSize: 10 }}> · {String(x.date).slice(8, 10)}/{String(x.date).slice(5, 7)}{x.member ? ` · ${x.member.split(' ')[0]}` : ''}{x.fromSav ? ' · 🏦' : ''}</span>
                          </span>
                          <span style={{ fontSize: 12, fontWeight: 600, color: P.rd, whiteSpace: 'nowrap' }}>
                            {x.fxAmt ? <span style={{ color: P.sb, fontWeight: 400, fontSize: 10 }}>{x.fxCur} {Number(x.fxAmt).toLocaleString('es-AR')} · </span> : null}
                            {x.cur !== tc ? <span style={{ color: P.sb, fontWeight: 400, fontSize: 10 }}>{fmt(x.amt, x.cur)}{x.v != null ? ' ≈ ' : ''}</span> : null}
                            {x.v != null ? fmt(x.v, tc) : <span style={{ fontSize: 10, color: P.sb }}>(sin cotización)</span>}
                          </span>
                        </div>
                      ))}
                      {gastos.some((x) => x.cur !== tc && x.v != null) && (
                        <div style={{ fontSize: 10, color: P.sb, marginTop: 4 }}>
                          Los gastos en otra moneda se suman convertidos a {curName(tc)} (dólar oficial venta{t.fxCur ? `; ${t.fxCur} con la cotización del viaje` : ''}).
                        </div>
                      )}
                    </div>
                  )}
                  {sinConvertir.length > 0 && (
                    <div style={{ fontSize: 10, color: P.am }}>
                      ⚠️ {sinConvertir.length} movimiento{sinConvertir.length > 1 ? 's' : ''} en otra moneda sin cotización no se suman. Cargá la cotización del viaje en "Editar".
                    </div>
                  )}

                  {/* Cierre del viaje: resumen antes de confirmar */}
                  {closingId === t.id && !t.closed && (
                    <>
                      {resumen}
                      <div style={{ display: 'flex', gap: 8 }}>
                        <button type="button" onClick={() => setClosingId(null)} style={{ ...btnS(P.cd, P.tx), border: `1px solid ${P.bd}`, flex: 1 }}>Todavía no</button>
                        <button type="button" onClick={() => { upd(t.id, { closed: true }); setClosingId(null); }} style={{ ...btnS(P.ac, '#fff'), flex: 2 }}>Terminar viaje</button>
                      </div>
                    </>
                  )}

                  {/* Ajustes del viaje */}
                  {editId === t.id ? (
                    tripForm(ef, setEf, tc, 'Guardar cambios', () => saveEdit(t), () => setEditId(null))
                  ) : (
                    <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap', borderTop: `1px solid ${P.bd}`, paddingTop: 10 }}>
                      {t.fxCur && (
                        <span style={{ fontSize: 11, color: P.sb }}>
                          1 {t.fxCur} = {Number(t.fxRate || 0).toLocaleString('es-AR')} {curName(tc)}
                        </span>
                      )}
                      <span style={{ flex: 1 }} />
                      <span onClick={() => { startEdit(t); setClosingId(null); }} style={{ fontSize: 11, color: P.ac, cursor: 'pointer', fontWeight: 600 }}>Editar</span>
                      <span
                        onClick={() => (t.closed ? upd(t.id, { closed: false }) : setClosingId(closingId === t.id ? null : t.id))}
                        style={{ fontSize: 11, color: P.ac, cursor: 'pointer', fontWeight: 600 }}
                      >
                        {t.closed ? 'Reabrir' : 'Terminar viaje'}
                      </span>
                      {confirmDel === t.id ? (
                        <span style={{ fontSize: 11 }}>
                          <span onClick={() => { saveTrips(trips.filter((x) => x.id !== t.id)); setConfirmDel(null); }} style={{ color: P.rd, cursor: 'pointer', fontWeight: 700 }}>Sí, borrar</span>
                          {' · '}
                          <span onClick={() => setConfirmDel(null)} style={{ color: P.sb, cursor: 'pointer' }}>No</span>
                        </span>
                      ) : (
                        <span onClick={() => setConfirmDel(t.id)} style={{ fontSize: 11, color: P.rd, cursor: 'pointer' }}>Borrar</span>
                      )}
                    </div>
                  )}
                  {confirmDel === t.id && (
                    <div style={{ fontSize: 10, color: P.sb }}>Se borra el viaje y el anotador. Los gastos y ahorros ya cargados quedan como movimientos normales.</div>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </Box>
  );
}

/* ── TX MODAL ── */
function TxModal({
  mode,
  initial,
  cur,
  onSave,
  onDelete,
  onClose,
  mob,
  defScope,
  setDefScope,
  myGroups,
  viewScope,
  customCats,
  userName,
  onSaveFav,
  knownCards = [],
  knownMembers = [],
  savedCards = [],
  onAddCard,
  knownClients = [],
  onAddClient,
  onAddSub,
  allTx = [],
  tripsAll = {},
}) {
  const [type, setType] = useState(initial?.type || 'gasto');
  const cats = getCats(type, customCats);
  // Un gasto de viaje siempre va en la categoría Viajes (los viejos estaban en Entretenimiento)
  const [cat, setCat] = useState(initial?.trip && (initial?.type || 'gasto') === 'gasto' ? TRIP_CAT : initial?.cat || cats[0].n);
  const [sub, setSub] = useState(initial?.sub || '');
  const [amt, setAmt] = useState(initial?.amt?.toString() || '');
  const [showCalc, setShowCalc] = useState(false);
  const [curSel, setCurSel] = useState(initial?.cur || cur);
  const [desc, setDesc] = useState(initial?.desc || '');
  const [date, setDate] = useState(initial?.date?.slice(0, 10) || td());
  const [recurring, setRecurring] = useState(initial?.recurring || false);
  const [freq, setFreq] = useState(initial?.freq || 'mensual');
  const [dueDay, setDueDay] = useState(initial?.dueDay ? String(initial.dueDay) : '');
  const [programado, setProgramado] = useState(initial?.pending || false);
  const [showMore, setShowMore] = useState(initial?.type === 'gasto');
  const [pay, setPay] = useState(initial?.pay || 'transferencia');
  const [cuotas, setCuotas] = useState(initial?.cuotas || 1);
  const [card, setCard] = useState(initial?.card || '');
  const [cardNet, setCardNet] = useState(initial?.cardNet || '');
  const [cardDue, setCardDue] = useState(
    initial?.cardDue ? String(initial.cardDue) : ''
  );
  const [susc, setSusc] = useState(initial?.susc || false);
  const [addingCard, setAddingCard] = useState(false);
  const [efundFlag, setEfundFlag] = useState(initial?.efund || false);
  const [efundAmt, setEfundAmt] = useState(
    initial?.efundAmt != null ? String(initial.efundAmt) : ''
  );
  // Viaje (Metas > Viajes) y monto en moneda del viaje
  const [tripId, setTripId] = useState(initial?.trip || '');
  const [fxAmt, setFxAmt] = useState(initial?.fxAmt != null ? String(initial.fxAmt) : '');
  const [fxRate, setFxRate] = useState(initial?.fxRate != null ? String(initial.fxRate) : '');
  // Gasto pagado con ahorros: '' | 'general' | 'efund'
  const [fromSav, setFromSav] = useState(initial?.fromSav || '');
  const [newClient, setNewClient] = useState('');
  const [addingSub, setAddingSub] = useState(false);
  const [newSubName, setNewSubName] = useState('');
  const submitNewSub = () => {
    const name = newSubName.trim();
    if (!name || !onAddSub) return;
    onAddSub(type, cat, name);
    setSub(name);
    setNewSubName('');
    setAddingSub(false);
  };
  const isG = type === 'gasto';
  const isSav = type === 'ahorro';
  const isClientSub = type === 'ingreso' && sub === 'Clientes';

  // Scope: personal or a group.
  // Al EDITAR, respetar el scope real del movimiento (no los defaults).
  const isEditing = !!initial?.id;
  const initScope = initial?.groupId
    ? initial.groupId
    : isEditing
    ? 'personal'
    : viewScope !== 'personal'
    ? viewScope
    : defScope === 'grupo' && myGroups.length > 0
    ? myGroups[0].id
    : 'personal';
  const [scope, setScope] = useState(initScope);
  const [member, setMember] = useState(initial?.member || userName || '');
  const tripList = (tripsAll[scope] || []).filter((t) => !t.closed || t.id === initial?.trip);
  const trip = tripList.find((t) => t.id === tripId);
  const numFx = (v) => Number(String(v || '').replace(',', '.')) || 0;
  const rateNum = numFx(fxRate) || (trip && trip.fxRate) || 0;
  const recalcFx = (a, r) => {
    const v = numFx(a) * (numFx(r) || (trip && trip.fxRate) || 0);
    if (v > 0) setAmt(String(Math.round(v)));
  };
  const pickTrip = (t) => {
    setTripId(t ? t.id : '');
    if (!t) {
      if (cat === TRIP_CAT) {
        setCat(cats.find((c) => c.n !== TRIP_CAT).n);
        setSub('');
      }
      return;
    }
    if (t.cur) setCurSel(t.cur);
    if (type === 'ahorro') {
      setCat('Reserva');
      setSub('Meta');
    } else if (cat !== TRIP_CAT) {
      setCat(TRIP_CAT);
      setSub('');
    }
  };
  // Con un viaje elegido el gasto solo puede ir en Viajes; sin viaje, Viajes no
  // aparece (salvo que el movimiento ya la tenga, ej: importado)
  const shownCats = !isG ? cats : tripId ? cats.filter((c) => c.n === TRIP_CAT) : cats.filter((c) => c.n !== TRIP_CAT || cat === TRIP_CAT);
  // Saldo disponible de cada bolsillo para quien carga el gasto, en el espacio elegido
  const savAvail = useMemo(() => {
    if (type !== 'gasto') return { general: 0, efund: 0 };
    const inGroup = scope !== 'personal';
    const scopeTx = allTx.filter((t) => (inGroup ? t.groupId === scope : !t.groupId));
    const who = inGroup ? member || userName : userName;
    return savingsByMember(scopeTx, curSel, userName, initial?.id)[who || 'Vos'] || { general: 0, efund: 0 };
  }, [type, scope, member, allTx, curSel, userName, initial?.id]);
  const [confirmDel, setConfirmDel] = useState(false);
  const cc = cats.find((c) => c.n === cat);
  const dateInputRef = useRef(null);
  const iS = {
    width: '100%',
    background: P.c2,
    border: `1px solid ${P.bd}`,
    color: P.tx,
    padding: '12px 14px',
    borderRadius: 12,
    fontSize: 14,
  };
  const dateLabel = (() => {
    const [y, m, d] = date.split('-').map(Number);
    if (!y) return date;
    const monAbbr = MO[m - 1];
    return date === td() ? `Hoy, ${d} ${monAbbr}` : `${d} ${monAbbr} ${y}`;
  })();
  const amountHint = type === 'ingreso' ? '¿Cuánto ingresó?' : type === 'ahorro' ? '¿Cuánto ahorraste?' : '¿Cuánto gastaste?';
  const quickFieldStyle = { background: P.cd, border: `1px solid ${P.bd}`, borderRadius: 14, padding: '12px 14px' };

  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        background: 'rgba(42,38,33,0.25)',
        display: 'flex',
        alignItems: mob ? 'flex-end' : 'center',
        justifyContent: 'center',
        zIndex: 200,
        backdropFilter: 'blur(6px)',
      }}
      onClick={onClose}
    >
      <div
        style={{
          background: P.cd,
          borderRadius: mob ? '22px 22px 0 0' : 22,
          padding: mob ? '18px 14px 28px' : 26,
          width: '100%',
          maxWidth: mob ? '100%' : 450,
          maxHeight: mob ? '92vh' : '88vh',
          overflowY: 'auto',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', position: 'relative', marginBottom: 16 }}>
          <button
            onClick={onClose}
            style={{ position: 'absolute', left: 0, width: 36, height: 36, borderRadius: 10, background: P.cd, border: `1px solid ${P.bd}`, color: P.sb, fontSize: 15, cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center' }}
          >
            ✕
          </button>
          <span style={{ fontSize: 17, fontWeight: 700, color: P.tx }}>
            {mode === 'edit' ? 'Editar movimiento' : 'Nuevo movimiento'}
          </span>
        </div>

        {/* Type */}
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 8, marginBottom: 16 }}>
          {[
            ['gasto', 'Gasto', P.rd, P.rb],
            ['ingreso', 'Ingreso', P.gn, P.gb],
            ['ahorro', 'Ahorro', P.ac, P.ab],
          ].map(([id, l, color, bg]) => (
            <button
              key={id}
              onClick={() => {
                setType(id);
                // Si hay un viaje elegido, mantener la categoría que corresponde al viaje
                setCat(tripId && id === 'gasto' ? TRIP_CAT : tripId && id === 'ahorro' ? 'Reserva' : (getCats(id, customCats)[0] || {}).n || '');
                setSub(tripId && id === 'ahorro' ? 'Meta' : '');
                if (id === 'ingreso') setTripId('');
              }}
              style={{
                background: type === id ? bg : P.cd,
                border: `1.5px solid ${type === id ? color : P.bd}`,
                color: type === id ? color : P.sb,
                padding: '10px 8px',
                borderRadius: 14,
                cursor: 'pointer',
                fontSize: 13,
                fontWeight: 600,
              }}
            >
              {l}
            </button>
          ))}
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>

          {/* Moneda */}
          <div style={{ display: 'flex', background: P.c2, borderRadius: 10, padding: 3, border: `1px solid ${P.bd}`, alignSelf: 'center' }}>
            {[['ARS', '$ ARS'], ['USD', 'US$ USD']].map(([c, l]) => (
              <button key={c} onClick={() => setCurSel(c)} style={{ background: curSel === c ? P.ac : 'transparent', color: curSel === c ? '#fff' : P.sb, border: 'none', padding: '5px 12px', borderRadius: 8, fontSize: 11, fontWeight: 700, cursor: 'pointer', transition: 'background .15s' }}>{l}</button>
            ))}
          </div>

          {/* Monto */}
          <div style={{ borderBottom: `1px solid ${P.bd}`, padding: '0 0 20px', textAlign: 'center' }}>
            <div style={{ fontSize: 16, fontWeight: 500, color: P.sb, marginBottom: 8 }}>{amountHint}</div>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 4 }}>
              <span style={{ fontSize: 40, fontWeight: 800, color: P.tx }}>{curSel === 'USD' ? 'US$' : '$'}</span>
              <input
                type="text"
                inputMode="decimal"
                placeholder="0"
                value={amt}
                onChange={(e) => setAmt(e.target.value.replace(/[^0-9+\-*/.,() ]/g, ''))}
                onFocus={() => setShowCalc(false)}
                autoFocus
                style={{
                  background: 'transparent',
                  border: 'none',
                  color: P.tx,
                  fontSize: 52,
                  fontWeight: 800,
                  textAlign: 'left',
                  width: '100%',
                  maxWidth: 200,
                  outline: 'none',
                  padding: 0,
                  minWidth: 0,
                  caretColor: P.bg === P_DARK.bg ? P.gn : P.ac,
                }}
              />
              <button
                type="button"
                onClick={() => setShowCalc((v) => !v)}
                title="Calculadora"
                style={{
                  background: showCalc ? P.ac : P.c2,
                  color: showCalc ? '#fff' : P.tx,
                  border: `1px solid ${showCalc ? P.ac : P.bd}`,
                  borderRadius: 10,
                  width: 34,
                  height: 34,
                  fontSize: 16,
                  cursor: 'pointer',
                  flexShrink: 0,
                }}
              >
                🧮
              </button>
            </div>
            <div style={{ fontSize: 12, fontWeight: 500, color: P.sb, marginTop: 8 }}>
              {showCalc ? 'Podés escribir una cuenta, ej: 1500+300*2' : 'Tocá para escribir el monto'}
            </div>

            {showCalc && (
              <div style={{ marginTop: 12, display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 6 }}>
                {['7', '8', '9', '÷', '4', '5', '6', '×', '1', '2', '3', '−', 'C', '0', '.', '+'].map((k) => (
                  <button
                    key={k}
                    type="button"
                    onClick={() => {
                      if (k === 'C') { setAmt(''); return; }
                      const op = k === '×' ? '*' : k === '÷' ? '/' : k === '−' ? '-' : k;
                      setAmt((prev) => prev + op);
                    }}
                    style={{
                      background: P.c2,
                      border: `1px solid ${P.bd}`,
                      color: '+−×÷'.includes(k) ? P.ac : P.tx,
                      borderRadius: 10,
                      padding: '12px 0',
                      fontSize: 16,
                      fontWeight: 700,
                      cursor: 'pointer',
                    }}
                  >
                    {k}
                  </button>
                ))}
                <button
                  type="button"
                  onClick={() => setAmt((prev) => prev.slice(0, -1))}
                  style={{ background: P.c2, border: `1px solid ${P.bd}`, color: P.tx, borderRadius: 10, padding: '12px 0', fontSize: 16, fontWeight: 700, cursor: 'pointer' }}
                >
                  ⌫
                </button>
                <button
                  type="button"
                  onClick={() => {
                    if (!/^[0-9+\-*/.,() ]+$/.test(amt)) return;
                    try {
                      const result = Function('"use strict";return (' + amt.replace(/,/g, '.') + ')')();
                      if (Number.isFinite(result)) setAmt(String(Math.round(result * 100) / 100));
                    } catch {}
                  }}
                  style={{ background: P.ac, border: 'none', color: '#fff', borderRadius: 10, padding: '12px 0', fontSize: 16, fontWeight: 700, cursor: 'pointer', gridColumn: 'span 3' }}
                >
                  = Calcular
                </button>
              </div>
            )}
          </div>

          {/* Viaje: va antes de la categoría porque la define */}
          {(isG || isSav) && tripList.length > 0 && (
            <div style={{ paddingBottom: 4 }}>
              <span style={{ fontSize: 14, fontWeight: 600, color: P.tx }}>✈️ {isSav ? '¿Es para un viaje?' : '¿Es de un viaje?'}</span>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 8 }}>
                {[null, ...tripList].map((t) => {
                  const on = t ? tripId === t.id : !tripId;
                  return (
                    <button key={t ? t.id : 'no'} type="button" onClick={() => pickTrip(t)} style={{ background: on ? P.ac : P.cd, border: `1px solid ${on ? P.ac : P.bd}`, color: on ? '#fff' : P.tx, padding: '6px 12px', borderRadius: 10, cursor: 'pointer', fontSize: 12, fontWeight: 600 }}>
                      {t ? t.name : 'No'}
                    </button>
                  );
                })}
              </div>
              {isG && trip && trip.fxCur && (
                <div style={{ display: 'flex', gap: 8, marginTop: 10, alignItems: 'flex-end' }}>
                  <div style={{ flex: 1 }}>
                    <Lbl>Monto en {trip.fxCur}</Lbl>
                    <input inputMode="decimal" value={fxAmt} onChange={(e) => { setFxAmt(e.target.value); recalcFx(e.target.value, fxRate); }} placeholder="0" style={{ ...iS, background: P.cd, marginTop: 4 }} />
                  </div>
                  <div style={{ flex: 1 }}>
                    <Lbl>1 {trip.fxCur} =</Lbl>
                    <input inputMode="decimal" value={fxRate} onChange={(e) => { setFxRate(e.target.value); recalcFx(fxAmt, e.target.value); }} placeholder={String(trip.fxRate || '')} style={{ ...iS, background: P.cd, marginTop: 4 }} />
                  </div>
                </div>
              )}
              {isG && trip && trip.fxCur && numFx(fxAmt) > 0 && (
                <div style={{ fontSize: 10, color: P.sb, marginTop: 4 }}>
                  {trip.fxCur} {numFx(fxAmt).toLocaleString('es-AR')} × {rateNum.toLocaleString('es-AR')} = {fmt(numFx(fxAmt) * rateNum, curSel)} (se carga en el monto)
                </div>
              )}
            </div>
          )}

          {/* Categoría */}
          <div>
            <Lbl>Categoría</Lbl>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 10 }}>
              {shownCats.map((c) => {
                const { c: iconColor, bg: iconBg } = catRowStyle(c.n);
                const selected = cat === c.n;
                return (
                  <button
                    key={c.n}
                    onClick={() => { setCat(c.n); setSub(''); }}
                    style={{
                      background: 'transparent',
                      border: 'none',
                      cursor: 'pointer',
                      padding: 0,
                      display: 'flex',
                      flexDirection: 'column',
                      alignItems: 'center',
                      gap: 5,
                    }}
                  >
                    <div style={{ width: 48, height: 48, borderRadius: 15, background: iconBg, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 20, boxShadow: selected ? `0 0 0 2px ${iconColor}` : 'none' }}>
                      {c.i}
                    </div>
                    <span style={{ fontSize: 11, fontWeight: 500, color: P.tx, textAlign: 'center', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '100%' }}>
                      {c.n}
                    </span>
                  </button>
                );
              })}
            </div>
            {cc && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 12, alignItems: 'center' }}>
                {(cc.s || []).map((s2) => (
                  <button key={s2} onClick={() => setSub(sub === s2 ? '' : s2)} style={{ background: sub === s2 ? `${P.ac}18` : P.cd, border: `1px solid ${sub === s2 ? P.ac : P.bd}`, color: sub === s2 ? P.ac : P.sb, padding: '6px 11px', borderRadius: 9, cursor: 'pointer', fontSize: 11 }}>
                    {s2}
                  </button>
                ))}
                {sub && !(cc.s || []).includes(sub) && (
                  <button type="button" style={{ background: `${P.ac}18`, border: `1px solid ${P.ac}`, color: P.ac, padding: '6px 11px', borderRadius: 9, fontSize: 11 }}>{sub}</button>
                )}
                {onAddSub && !addingSub && (
                  <button type="button" onClick={() => setAddingSub(true)} title="Agregar subcategoría" style={{ background: P.gb, border: `1px solid ${P.gn}25`, color: P.gn, width: 30, height: 28, borderRadius: 9, cursor: 'pointer', fontSize: 16, fontWeight: 700, lineHeight: 1 }}>+</button>
                )}
              </div>
            )}
            {cc && onAddSub && addingSub && (
              <div style={{ display: 'flex', gap: 6, marginTop: 8 }}>
                <input
                  autoFocus
                  type="text"
                  placeholder={`Nueva subcategoría de ${cc.n}...`}
                  value={newSubName}
                  onChange={(e) => setNewSubName(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter') submitNewSub(); }}
                  style={{ ...iS, flex: 1, padding: '8px 12px', fontSize: 13 }}
                />
                <button type="button" onClick={submitNewSub} style={{ background: P.gb, color: P.gn, border: `1px solid ${P.gn}25`, borderRadius: 10, padding: '0 14px', fontSize: 13, fontWeight: 700, cursor: 'pointer' }}>Agregar</button>
                <button type="button" onClick={() => { setAddingSub(false); setNewSubName(''); }} style={{ background: 'transparent', color: P.sb, border: 'none', fontSize: 16, cursor: 'pointer' }}>✕</button>
              </div>
            )}
          </div>

          {/* Cliente (solo Ingreso > Trabajo > Clientes) */}
          {isClientSub && (
            <div style={quickFieldStyle}>
              <Lbl>Cliente</Lbl>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 6 }}>
                {knownClients.map((c) => (
                  <button
                    key={c}
                    type="button"
                    onClick={() => setDesc(c)}
                    style={{
                      background: desc === c ? P.ac : P.cd,
                      color: desc === c ? '#fff' : P.tx,
                      border: `1px solid ${desc === c ? P.ac : P.bd}`,
                      borderRadius: 20,
                      padding: '7px 14px',
                      fontSize: 12,
                      fontWeight: 600,
                      cursor: 'pointer',
                    }}
                  >
                    {c}
                  </button>
                ))}
              </div>
              <div style={{ display: 'flex', gap: 6, marginTop: 8 }}>
                <input
                  type="text"
                  placeholder="Nuevo cliente..."
                  value={newClient}
                  onChange={(e) => setNewClient(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key !== 'Enter' || !newClient.trim()) return;
                    const name = newClient.trim();
                    setDesc(name);
                    if (onAddClient && !knownClients.includes(name)) onAddClient(name);
                    setNewClient('');
                  }}
                  style={{ ...iS, flex: 1 }}
                />
                <button
                  type="button"
                  onClick={() => {
                    const name = newClient.trim();
                    if (!name) return;
                    setDesc(name);
                    if (onAddClient && !knownClients.includes(name)) onAddClient(name);
                    setNewClient('');
                  }}
                  style={{ background: P.gb, color: P.gn, border: `1px solid ${P.gn}25`, borderRadius: 10, padding: '0 14px', fontSize: 13, fontWeight: 700, cursor: 'pointer' }}
                >
                  + Agregar
                </button>
              </div>
            </div>
          )}

          {/* Nota */}
          <div style={quickFieldStyle}>
            <Lbl>{isClientSub ? 'Nota (opcional)' : 'Nota'}</Lbl>
            <input type="text" placeholder="Ej: Sueldo, Super, Alquiler..." value={desc} onChange={(e) => setDesc(e.target.value)} style={{ background: 'transparent', border: 'none', color: P.tx, fontSize: 13, fontWeight: 600, width: '100%', padding: 0, outline: 'none' }} />
          </div>

          {/* Campos rápidos */}
          <div style={{ display: 'grid', gridTemplateColumns: isG ? '1fr 1fr' : '1fr', gap: 10 }}>
            <div style={{ ...quickFieldStyle, position: 'relative', cursor: 'pointer' }} onClick={() => dateInputRef.current?.showPicker?.() || dateInputRef.current?.click()}>
              <Lbl>Fecha</Lbl>
              <div style={{ fontSize: 13, fontWeight: 600, color: P.tx }}>{dateLabel}</div>
              <input
                ref={dateInputRef}
                type="date"
                value={date}
                onChange={(e) => setDate(e.target.value)}
                style={{ position: 'absolute', inset: 0, opacity: 0, cursor: 'pointer', width: '100%', height: '100%' }}
              />
            </div>
            {isG && (
              <div style={quickFieldStyle}>
                <Lbl>Medio</Lbl>
                <select
                  value={pay}
                  onChange={(e) => { setPay(e.target.value); if (e.target.value !== 'credito') setCuotas(1); }}
                  style={{ background: 'transparent', border: 'none', color: P.tx, fontSize: 13, fontWeight: 600, width: '100%', padding: 0, outline: 'none', colorScheme: P.bg === P_DARK.bg ? 'dark' : 'light' }}
                >
                  <option value="efectivo" style={{ background: P.cd, color: P.tx }}>Efectivo</option>
                  <option value="transferencia" style={{ background: P.cd, color: P.tx }}>Transferencia</option>
                  <option value="credito" style={{ background: P.cd, color: P.tx }}>Crédito</option>
                </select>
              </div>
            )}
          </div>

          {/* Opciones */}
          <div style={{ background: P.bg, border: `1px solid ${P.bd}`, borderRadius: 18, padding: '6px 16px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '12px 0' }}>
              <span style={{ fontSize: 14, fontWeight: 600, color: P.tx }}>🔄 {type === 'ingreso' ? 'Ingreso' : type === 'ahorro' ? 'Ahorro' : 'Gasto'} recurrente</span>
              <Switch on={recurring} onClick={() => setRecurring(!recurring)} />
            </div>
            {recurring && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10, borderTop: `1px solid ${P.bd}`, padding: '12px 0' }}>
                {isG && (
                  <div>
                    <Lbl>Tipo</Lbl>
                    <div style={{ display: 'flex', background: P.cd, borderRadius: 12, padding: 3, border: `1px solid ${P.bd}` }}>
                      {[[false, '🔄 Recurrente'], [true, '💳 Suscripción']].map(([v, l]) => (
                        <button key={String(v)} onClick={() => setSusc(v)} style={{ flex: 1, background: susc === v ? P.ac : 'transparent', color: susc === v ? '#fff' : P.sb, border: 'none', padding: '9px', borderRadius: 9, fontSize: 12, fontWeight: 600, cursor: 'pointer' }}>{l}</button>
                      ))}
                    </div>
                  </div>
                )}
                <div>
                  <Lbl>¿Cada cuánto?</Lbl>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                    {[['mensual', 'Mensual'], ['semanal', 'Semanal'], ['quincenal', 'Quincenal'], ['anual', 'Anual']].map(([id, l]) => (
                      <button key={id} onClick={() => setFreq(id)} style={{ background: freq === id ? P.ac : P.cd, border: `1px solid ${freq === id ? P.ac : P.bd}`, color: freq === id ? '#fff' : P.tx, padding: '6px 12px', borderRadius: 10, cursor: 'pointer', fontSize: 12, fontWeight: 500 }}>{l}</button>
                    ))}
                  </div>
                </div>
                {freq === 'mensual' && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                    <input type="number" min="1" max="31" placeholder="Día venc." value={dueDay} onChange={(e) => setDueDay(e.target.value)} style={{ ...iS, background: P.cd, width: 120 }} />
                    <span style={{ fontSize: 11, color: P.sb }}>de cada mes (opcional)</span>
                  </div>
                )}
              </div>
            )}
            {isG && (
              <div style={{ borderTop: `1px solid ${P.bd}`, padding: '12px 0' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span style={{ fontSize: 14, fontWeight: 600, color: P.tx }}>💰 ¿Lo pagás con ahorros?</span>
                  <Switch on={!!fromSav} onClick={() => setFromSav(fromSav ? '' : 'general')} color={P.gn} />
                </div>
                {fromSav && (
                  <div style={{ marginTop: 10 }}>
                    <div style={{ display: 'flex', gap: 6 }}>
                      {[['general', '🏦 Ahorro'], ['efund', '🛡️ Fondo emergencia']].map(([id, l]) => (
                        <button
                          key={id}
                          type="button"
                          onClick={() => setFromSav(id)}
                          style={{ flex: 1, background: fromSav === id ? P.gn : P.cd, border: `1px solid ${fromSav === id ? P.gn : P.bd}`, color: fromSav === id ? '#fff' : P.tx, padding: '8px 10px', borderRadius: 10, cursor: 'pointer', fontSize: 12, fontWeight: 600, textAlign: 'left' }}
                        >
                          {l}
                          <div style={{ fontSize: 10, fontWeight: 500, opacity: 0.85 }}>Disponible: {fmt(savAvail[id], curSel)}</div>
                        </button>
                      ))}
                    </div>
                    {Number(String(amt).replace(',', '.')) > savAvail[fromSav] && (
                      <div style={{ fontSize: 10, color: P.rd, marginTop: 4 }}>
                        ⚠️ El gasto supera lo que tenés en ese ahorro; va a quedar en negativo.
                      </div>
                    )}
                    <div style={{ fontSize: 10, color: P.sb, marginTop: 4 }}>
                      Se descuenta de tu ahorro y no baja el balance del mes.
                    </div>
                  </div>
                )}
              </div>
            )}
            {isSav && (
              <div style={{ borderTop: `1px solid ${P.bd}`, padding: '12px 0' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span style={{ fontSize: 14, fontWeight: 600, color: P.tx }}>🛡️ ¿Es para el fondo de emergencia?</span>
                  <Switch on={efundFlag} onClick={() => setEfundFlag(!efundFlag)} color={P.rd} />
                </div>
                {efundFlag && (
                  <div style={{ marginTop: 10 }}>
                    <Lbl>¿Cuánto va al fondo?</Lbl>
                    <input
                      type="number"
                      placeholder={amt || '0'}
                      value={efundAmt}
                      onChange={(e) => setEfundAmt(e.target.value)}
                      style={{ ...iS, background: P.cd, marginTop: 4 }}
                    />
                    <div style={{ fontSize: 10, color: P.sb, marginTop: 4 }}>
                      Dejalo vacío para que vaya todo el monto. Lo que va al fondo se descuenta del ahorro general.
                    </div>
                  </div>
                )}
              </div>
            )}
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '12px 0', borderTop: `1px solid ${P.bd}` }}>
              <span style={{ fontSize: 14, fontWeight: 600, color: P.tx }}>📅 Programado / pendiente</span>
              <Switch on={programado} onClick={() => setProgramado(!programado)} color={P.am} />
            </div>
            {programado && (
              <div style={{ fontSize: 11, color: P.sb, background: P.am + '14', borderRadius: 10, padding: '8px 11px', marginBottom: 12 }}>
                📅 Queda <b>pendiente</b> y no baja el presupuesto hasta que lo marques como pagado.
              </div>
            )}
          </div>

          {/* Más opciones toggle */}
          <button type="button" onClick={() => setShowMore((v) => !v)} style={{ alignSelf: 'flex-start', background: 'transparent', border: 'none', color: P.ac, fontSize: 12, fontWeight: 600, cursor: 'pointer', padding: '2px 0' }}>
            {showMore ? '▴ Menos opciones' : '▾ Más opciones (cuotas, tarjeta, espacio)'}
          </button>

          {showMore && (
            <>
              {isG && pay === 'credito' && (
                <div>
                  <Lbl>Cuotas</Lbl>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 3 }}>
                    {[1, 2, 3, 6, 12, 18].map((c) => (
                      <button key={c} onClick={() => setCuotas(c)} style={{ background: cuotas === c ? P.ac : P.c2, border: `1px solid ${cuotas === c ? P.ac : P.bd}`, color: cuotas === c ? '#fff' : P.tx, padding: '7px 12px', borderRadius: 10, cursor: 'pointer', fontSize: 12, fontWeight: 600 }}>
                        {c === 1 ? '1 pago' : `${c}x`}
                      </button>
                    ))}
                  </div>
                  {cuotas > 1 && amt && <div style={{ marginTop: 5, fontSize: 11, color: P.ac, background: P.ab, padding: '4px 8px', borderRadius: 8 }}>{cuotas} cuotas de {fmt(Math.ceil(Number(amt) / cuotas), curSel)}</div>}
                </div>
              )}
              {isG && pay === 'credito' && (
                <div>
                  <Lbl>Tarjeta de crédito</Lbl>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                    {savedCards.map((c) => {
                      const on = !addingCard && card === c.name;
                      return (
                        <button key={c.id || c.name} onClick={() => { setCard(c.name); setCardDue(''); setCardNet(''); setAddingCard(false); }} style={{ background: on ? P.ac : P.cd, border: `1px solid ${on ? P.ac : P.bd}`, color: on ? '#fff' : P.tx, padding: '8px 14px', borderRadius: 11, cursor: 'pointer', fontSize: 12, fontWeight: 600, display: 'flex', alignItems: 'center', gap: 5 }}>
                          💳 {c.name}
                        </button>
                      );
                    })}
                    <button onClick={() => { setAddingCard(true); setCard(''); setCardDue(''); setCardNet(''); }} style={{ background: addingCard ? `${P.ac}18` : 'transparent', border: `1px dashed ${P.ac}`, color: P.ac, padding: '8px 14px', borderRadius: 11, cursor: 'pointer', fontSize: 12, fontWeight: 600 }}>
                      + Nueva
                    </button>
                  </div>
                  {addingCard && (
                    <input placeholder="Nombre de la tarjeta" value={card} onChange={(e) => setCard(e.target.value)} style={{ ...iS, background: P.cd, marginTop: 8 }} />
                  )}
                  {(() => {
                    const sel = savedCards.find((c) => c.name === card);
                    if (!addingCard && card && sel && !sel.cierre) {
                      return <div style={{ marginTop: 8, fontSize: 11, color: P.am, fontWeight: 600 }}>⚠️ Sin fecha de cierre para esta tarjeta. Configurala en ⚙️ Config.</div>;
                    }
                    return null;
                  })()}
                </div>
              )}

              {/* Scope */}
              <div style={{ background: P.bg, borderRadius: 14, padding: 12, border: `1px solid ${P.bd}` }}>
                <Lbl>Guardar en</Lbl>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 4 }}>
                  <button onClick={() => setScope('personal')} style={{ background: scope === 'personal' ? P.ac : P.cd, border: `1px solid ${scope === 'personal' ? P.ac : P.bd}`, color: scope === 'personal' ? '#fff' : P.tx, padding: '6px 14px', borderRadius: 10, cursor: 'pointer', fontSize: 12, fontWeight: 500 }}>👤 Personal</button>
                  {myGroups.map((g) => (
                    <button key={g.id} onClick={() => setScope(g.id)} style={{ background: scope === g.id ? P.pu : P.cd, border: `1px solid ${scope === g.id ? P.pu : P.bd}`, color: scope === g.id ? '#fff' : P.tx, padding: '6px 14px', borderRadius: 10, cursor: 'pointer', fontSize: 12, fontWeight: 500 }}>👥 {g.name}</button>
                  ))}
                </div>
              </div>
              {scope !== 'personal' && (
                <div>
                  <Lbl>{type === 'ingreso' ? '¿A quién ingresó?' : '¿Quién pagó?'}</Lbl>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                    {Array.from(new Set([userName, ...((myGroups.find((g) => g.id === scope) || {}).memberNames || []), ...knownMembers].filter(Boolean))).map((nm) => (
                      <button key={nm} onClick={() => setMember(nm)} style={{ background: member === nm ? P.pu : P.c2, border: `1px solid ${member === nm ? P.pu : P.bd}`, color: member === nm ? '#fff' : P.tx, padding: '6px 12px', borderRadius: 10, cursor: 'pointer', fontSize: 12, fontWeight: 500 }}>{nm}</button>
                    ))}
                  </div>
                </div>
              )}
            </>
          )}

          {/* Save / Cancel / Delete */}
          <div style={{ display: 'flex', gap: 6, marginTop: 4 }}>
            {mode === 'edit' && !confirmDel && (
              <button onClick={() => setConfirmDel(true)} style={{ background: P.rb, border: `1px solid ${P.rd}20`, color: P.rd, padding: '12px', borderRadius: 14, cursor: 'pointer', fontSize: 12, fontWeight: 600 }}>🗑️</button>
            )}
            {mode === 'edit' && confirmDel && (
              <button
                onClick={onDelete}
                style={{
                  background: P.rd,
                  border: 'none',
                  color: '#fff',
                  padding: '12px',
                  borderRadius: 14,
                  cursor: 'pointer',
                  fontSize: 12,
                  fontWeight: 600,
                  flex: 1,
                }}
              >
                Confirmar eliminar
              </button>
            )}
            {!confirmDel && (
              <button
                onClick={() => {
                  const amtNum = evalAmount(amt);
                  if (!amtNum || amtNum <= 0) {
                    notify('Ingresá un monto mayor a 0.', 'error');
                    return;
                  }
                  const isGroupScope = scope !== 'personal';
                  const txData = {
                    ...(mode === 'edit' ? initial : {}),
                    type,
                    cat,
                    sub,
                    amt: amtNum,
                    desc,
                    date,
                    cur: curSel,
                    recurring,
                    pending: programado,
                    freq: recurring ? freq : undefined,
                    dueDay: recurring && freq === 'mensual' && dueDay ? Number(dueDay) : undefined,
                    serieId: recurring
                      ? initial?.serieId ||
                        'r' +
                          Date.now().toString(36) +
                          Math.random().toString(36).slice(2, 7)
                      : undefined,
                    pay: isG ? pay : undefined,
                    cuotas: isG && pay === 'credito' ? cuotas : undefined,
                    card: isG && pay === 'credito' ? card || undefined : undefined,
                    cardNet:
                      isG && pay === 'credito' ? cardNet || undefined : undefined,
                    cardDue:
                      isG && pay === 'credito' && cardDue
                        ? Number(cardDue)
                        : undefined,
                    susc: isG && recurring && susc ? true : undefined,
                    // Viaje: null (no undefined) para que al editar se borre si se sacó
                    trip: tripId || (initial?.trip ? null : undefined),
                    planItem: tripId && initial?.planItem ? initial.planItem : initial?.planItem ? null : undefined,
                    fxAmt: isG && trip?.fxCur && numFx(fxAmt) ? numFx(fxAmt) : initial?.fxAmt ? null : undefined,
                    fxCur: isG && trip?.fxCur && numFx(fxAmt) ? trip.fxCur : initial?.fxCur ? null : undefined,
                    fxRate: isG && trip?.fxCur && numFx(fxAmt) ? rateNum : initial?.fxRate ? null : undefined,
                    // null (no undefined) para que al editar se borre si se destildó
                    fromSav: isG && fromSav ? fromSav : initial?.fromSav ? null : undefined,
                    efund: isSav && efundFlag ? true : undefined,
                    efundAmt:
                      isSav && efundFlag
                        ? Math.min(
                            amtNum,
                            Number(String(efundAmt).replace(',', '.')) || amtNum
                          )
                        : undefined,
                    scope: isGroupScope ? 'grupo' : 'personal',
                    groupId: isGroupScope ? scope : undefined,
                    member: isGroupScope ? member || userName : undefined,
                  };
                  if (isG && pay === 'credito' && card && onAddCard && !savedCards.some((c) => c.name === card)) {
                    onAddCard(card);
                  }
                  onSave(txData);
                }}
                style={{
                  flex: 1,
                  background: type === 'ingreso' ? P.gn : type === 'ahorro' ? P.ac : P.rd,
                  border: 'none',
                  color: '#fff',
                  padding: '16px',
                  borderRadius: 18,
                  cursor: 'pointer',
                  fontSize: 16,
                  fontWeight: 700,
                }}
              >
                {mode === 'edit' ? 'Actualizar' : `Guardar ${type}`}
              </button>
            )}
          </div>
          {mode !== 'edit' && onSaveFav && (
            <button
              onClick={() => {
                const amtNum = evalAmount(amt);
                onSaveFav({
                  type,
                  cat,
                  sub,
                  amt: amtNum > 0 ? amtNum : undefined,
                  desc,
                  cur: curSel,
                  pay: isG ? pay : undefined,
                });
                notify('Guardado en favoritos ⭐', 'success');
              }}
              style={{
                width: '100%',
                marginTop: 8,
                order: 11,
                background: 'transparent',
                border: 'none',
                color: P.sb,
                fontSize: 12,
                cursor: 'pointer',
                padding: 4,
              }}
            >
              ⭐ Guardar como favorito
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
