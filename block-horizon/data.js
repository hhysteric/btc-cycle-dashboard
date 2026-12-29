const dayMilliseconds = 86_400_000;
const maximumPriceAge = 40 * dayMilliseconds;
const publishedData = 'https://hhysteric.github.io/btc-cycle-dashboard/data/';

export const PHASES = [
    { id: 'bottom', label: '接近底部', range: '<25', color: '#225EA8' },
    { id: 'bear', label: '偏熊', range: '25–<50', color: '#92B8E5' },
    { id: 'bull', label: '偏牛', range: '50–<75', color: '#F0A6B8' },
    { id: 'top', label: '接近顶部', range: '75–100', color: '#C51B46' },
];

export const METRICS = [
    { key: 'cycle_index', label: 'Cycle Index', name: 'Cycle Index（综合周期指数）' },
    { key: 'nupl', label: 'NUPL', name: 'NUPL (Net Unrealized Profit/Loss)' },
    { key: 'thermocap_ratio', label: 'Market Cap / Thermocap', name: 'Market Cap to Thermocap Ratio' },
    { key: 'nupl_lts', label: 'NUPL LTS', name: 'NUPL Long Term Supply (LTS)' },
    { key: 'utxos_in_profit', label: 'UTXOs in Profit (%)', name: 'UTXOs in Profit (%)' },
    { key: 'rp_sts', label: 'Realized Price - STS', name: 'Realized Price - Short Term Supply (STS)' },
    { key: 'nupl_sts', label: 'NUPL STS', name: 'NUPL Short Term Supply (STS)' },
    { key: 'delta_price', label: 'Delta Price', name: 'Delta Price' },
    { key: 'realized_price', label: 'Realized Price', name: 'Realized Price' },
    { key: 'mvrv', label: 'MVRV', name: 'MVRV (Market Value to Realized Value Ratio)' },
    { key: 'balanced_price', label: 'Balanced Price', name: 'Balanced Price' },
    { key: 'mvrv_sts', label: 'MVRV STS', name: 'MVRV Short Term Supply (STS)' },
    { key: 'top_price', label: 'Top Price', name: 'Top Price' },
    { key: 'mvrv_z', label: 'MVRV Z-Score', name: 'MVRV Z-Score' },
    { key: 'mvrv_lts', label: 'MVRV LTS', name: 'MVRV Long Term Supply (LTS)' },
    { key: 'rp_lts', label: 'Realized Price - LTS', name: 'Realized Price - Long Term Supply (LTS)' },
    { key: 'supply_in_profit', label: 'Supply in Profit (%)', name: 'Supply in Profit (%)' },
];

export function phaseFor(value) {
    if (!Number.isFinite(value) || value < 0 || value > 100) return null;
    return PHASES[Math.min(Math.floor(value / 25), PHASES.length - 1)];
}

function field(value = '') {
    return value.trim().replace(/^"|"$/g, '');
}

function utcDay(date) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
    const time = Date.parse(date);
    if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== date) return null;
    return time;
}

function parseSignals(csv) {
    const [header, ...lines] = csv.trim().split(/\r?\n/);
    const columns = header.split(',').map(field);
    const dayColumn = columns.indexOf('Datetime');
    const metricColumns = METRICS.map(({ key }) => [key, columns.indexOf(key)]);

    if (dayColumn === -1 || metricColumns.some(([, column]) => column === -1)) {
        throw new Error('信号数据文件缺少必要的列。');
    }

    const rows = new Map();

    for (const line of lines) {
        const cells = line.split(',');
        const date = field(cells[dayColumn]);
        const time = utcDay(date);
        if (time === null) continue;

        const values = {};
        for (const [key, column] of metricColumns) {
            const raw = field(cells[column]);
            const value = raw === '' ? NaN : Number(raw);
            values[key] = phaseFor(value) ? value : null;
        }

        rows.set(time, { date, time, values, price: null });
    }

    const samples = [...rows.values()];
    if (!samples.some(row => Object.values(row.values).some(value => value !== null))) {
        throw new Error('信号数据文件没有有效记录。');
    }
    return samples.sort((a, b) => a.time - b.time);
}

function parsePrices(csv) {
    const [header, ...lines] = csv.trim().split(/\r?\n/);
    const columns = header.split(';').map(field);
    const dateColumn = columns.indexOf('timeOpen');
    const priceColumn = columns.indexOf('close');
    if (dateColumn === -1 || priceColumn === -1) throw new Error('BTC 价格文件缺少必要的列。');

    const rows = new Map();
    for (const line of lines) {
        const cells = line.split(';');
        const timestamp = field(cells[dateColumn]);
        if (utcDay(timestamp.slice(0, 10)) === null) continue;
        const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(timestamp);
        const observedTime = Date.parse(timestamp.includes('T') && !hasZone ? `${timestamp}Z` : timestamp);
        const price = Number(field(cells[priceColumn]));
        if (!Number.isFinite(observedTime) || !Number.isFinite(price) || price <= 0) continue;
        const date = new Date(observedTime).toISOString().slice(0, 10);
        const time = Date.parse(date);
        rows.set(time, { date, time, price });
    }

    return [...rows.values()].sort((a, b) => a.time - b.time);
}

function alignPrices(rows, prices) {
    let priceIndex = 0;
    for (const row of rows) {
        // Rows are in ascending order. Never match a close after the signal date.
        while (priceIndex < prices.length && prices[priceIndex].time <= row.time) priceIndex += 1;
        const match = prices[priceIndex - 1];
        if (match && row.time - match.time <= maximumPriceAge) row.price = match.price;
    }
}

function monthStart({ date }) {
    return Date.parse(`${date.slice(0, 7)}-01`);
}

function weekStart({ time }) {
    const weekday = new Date(time).getUTCDay();
    return time - ((weekday + 6) % 7) * dayMilliseconds;
}

function averageSignals(rows, periodStart) {
    const periods = new Map();
    const keys = METRICS.map(({ key }) => key);
    for (const row of rows) {
        const time = periodStart(row);
        if (!periods.has(time)) {
            periods.set(time, { sums: Array(keys.length).fill(0), counts: Array(keys.length).fill(0) });
        }
        const { sums, counts } = periods.get(time);
        keys.forEach((key, index) => {
            if (row.values[key] === null) return;
            sums[index] += row.values[key];
            counts[index] += 1;
        });
    }

    return Array.from(periods, ([time, { sums, counts }]) => {
        const date = new Date(time).toISOString().slice(0, 10);
        const values = Object.fromEntries(keys.map((key, index) => [key, counts[index] ? sums[index] / counts[index] : null]));
        return { date, time, values, price: null };
    });
}

function weeklyCloses(rows) {
    const weeks = new Map();
    for (const row of rows) {
        weeks.set(weekStart(row), row);
    }
    return [...weeks.values()];
}

// Match the updater's window of 14 completed UTC days, excluding an open day.
export function hasRecentGap(rows, now = Date.now()) {
    const today = Math.floor(now / dayMilliseconds) * dayMilliseconds;
    let index = rows.findLastIndex(row => row.time < today);
    for (let days = 1; days <= 14; days++, index--) {
        const row = rows[index];
        if (row?.time !== today - days * dayMilliseconds || Object.values(row.values).includes(null)) {
            return true;
        }
    }
    return false;
}

async function fetchCsv(url, label) {
    const response = await fetch(url, { cache: 'no-cache', signal: AbortSignal.timeout?.(10_000) });
    if (!response.ok) throw new Error(`${label}加载失败（HTTP ${response.status}）。`);
    return response.text();
}

async function readData(filename, label, parse) {
    try {
        const csv = await fetchCsv(`../data/${filename}`, label);
        return { csv, rows: parse(csv) };
    } catch {
        const csv = await fetchCsv(publishedData + filename, label);
        return { csv, rows: parse(csv) };
    }
}

export async function loadTimeline(previous = null, force = false) {
    // A fresh URL also bypasses cached responses at the static host on manual checks.
    const version = force ? Date.now() : Math.floor(Date.now() / (30 * 60_000));
    const [signalsFile, pricesFile] = await Promise.all([
        readData(`blockhorizon_signals_daily.csv?v=${version}`, '日线信号', parseSignals),
        readData(`btc_historical.csv?v=${version}`, 'BTC 价格', parsePrices).catch(() => ({ rows: [] })),
    ]);

    const { csv, rows } = signalsFile;
    if (previous && rows.at(-1).time < previous.rows.at(-1).time) {
        throw new Error('收到的日线早于当前版本。');
    }
    let prices = pricesFile.rows;
    if (previous) {
        const oldPrices = previous.prices;
        if (!prices.length || prices.at(-1).time < oldPrices.at(-1)?.time) prices = oldPrices;
        const samePrices = prices.length === oldPrices.length && prices.every(({ time, price }, i) =>
            time === oldPrices[i].time && price === oldPrices[i].price
        );
        if (csv === previous.csv && samePrices) return previous;
    }
    alignPrices(rows, prices);
    const latestValues = rows.at(-1).values;
    const [cycleIndex, ...signals] = METRICS;
    signals.sort((a, b) => (latestValues[b.key] ?? -1) - (latestValues[a.key] ?? -1));

    return {
        csv,
        rows,
        monthly: averageSignals(rows, monthStart),
        weekly: weeklyCloses(rows),
        weeklyAverage: averageSignals(rows, weekStart),
        prices,
        metrics: [cycleIndex, ...signals],
    };
}
