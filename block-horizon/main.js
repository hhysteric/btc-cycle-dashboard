import { PHASES, hasRecentGap, loadTimeline, phaseFor } from './data.js?v=20261229';
import { createTimelineChart, sampleEnd } from './chart.js?v=20261229';
import { createRangeControl } from './range.js?v=20261215';
import { createSignalTable } from './table.js?v=20261229';

const byId = id => document.getElementById(id);
const number = new Intl.NumberFormat('zh-CN');
const score = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 });
const chartStatus = byId('chart-status');
const statusMessage = byId('status-message');
const retry = byId('retry');
const refreshButton = byId('refresh');
const refreshStatus = byId('refresh-status');

function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
}

function phaseLegend() {
    return PHASES.map(phase => {
        const item = element('li');
        const swatch = element('span', 'legend-swatch');
        swatch.style.setProperty('--phase-color', phase.color);
        swatch.setAttribute('aria-hidden', 'true');
        item.append(swatch, element('span', '', phase.label), element('span', 'legend-range', phase.range));
        return item;
    });
}

function renderSummary({ date, values }, metrics) {
    const cycle = values.cycle_index;
    const phase = phaseFor(cycle);
    const phaseBadge = byId('cycle-phase');
    byId('cycle-score').textContent = cycle === null ? '—' : score.format(cycle);
    phaseBadge.hidden = !phase;
    if (phase) {
        phaseBadge.dataset.phase = phase.id;
        phaseBadge.textContent = phase.label;
    }

    const signals = metrics.slice(1).map(({ key }) => values[key]).filter(value => value !== null);
    byId('low-count').textContent = signals.length ? signals.filter(value => value < 25).length : '—';
    byId('signal-count').textContent = '/ ' + signals.length;
    const sampleDate = byId('sample-date');
    sampleDate.dateTime = date;
    sampleDate.textContent = date;
}

function metricLabels(container, metrics, values) {
    container.replaceChildren(...metrics.map(metric => {
        const value = values[metric.key];
        const phase = phaseFor(value);
        const row = element('div', 'metric-label');
        const name = element('span', 'metric-name', metric.label);
        const reading = element('span', 'metric-score', value === null ? '—' : score.format(value));
        name.title = metric.name;
        if (phase) reading.dataset.phase = phase.id;
        row.append(name, reading);
        return row;
    }));
}

function presetStart(rows, years, monthly) {
    if (!years) return 0;

    const from = new Date(rows.at(-1).time);
    if (monthly) {
        from.setUTCMonth(from.getUTCMonth() - years * 12 + 1);
    } else {
        const day = from.getUTCDate();
        from.setUTCFullYear(from.getUTCFullYear() - years);
        if (from.getUTCDate() !== day) from.setUTCDate(0);
    }
    return Math.min(rows.findIndex(row => row.time >= from.getTime()), Math.max(0, rows.length - 2));
}

function setupFullscreen(section, button) {
    const background = [...document.querySelectorAll('.sidebar, .topbar, .intro, .summary, .content > section, .skip-link')]
        .filter(part => part !== section);

    function sync() {
        const active = document.fullscreenElement === section || section.classList.contains('is-expanded');
        const label = active ? '退出全屏' : '全屏显示图表';
        button.setAttribute('aria-pressed', String(active));
        button.setAttribute('aria-label', label);
        button.title = label;
    }

    function expandInPage(active) {
        section.classList.toggle('is-expanded', active);
        document.body.classList.toggle('has-expanded-chart', active);
        for (const part of background) part.inert = active;
        sync();
        button.focus({ preventScroll: true });
    }

    button.addEventListener('click', async () => {
        if (section.classList.contains('is-expanded')) {
            expandInPage(false);
        } else if (document.fullscreenElement === section) {
            await document.exitFullscreen();
        } else {
            try {
                await section.requestFullscreen();
            } catch {
                expandInPage(true);
            }
        }
    });

    document.addEventListener('fullscreenchange', sync);
    document.addEventListener('keydown', event => {
        if (event.key === 'Escape' && section.classList.contains('is-expanded')) expandInPage(false);
    });
}

function mountChart(section, resolution) {
    const monthly = resolution === 'monthly';
    const averaged = resolution !== 'daily';
    const unit = { daily: '个采样日', monthly: '个月', weekly: '周' }[resolution];
    const formatDate = ({ date }) => monthly ? date.slice(0, 7) : date;
    const fragment = byId('chart-template').content.cloneNode(true);
    section.querySelector('.timeline-header').append(fragment.querySelector('.chart-controls'));
    section.querySelector('.timeline-footer').before(fragment);
    const find = selector => section.querySelector(selector);
    const matrix = find('.matrix');
    const subtitle = find('.timeline-subtitle');
    const priceToggle = find('.price-toggle');
    const priceLabel = find('.price-toggle-label');
    const scaleButton = find('.scale-button');
    const expandButton = find('.expand-button');
    const zoomIn = find('.zoom-in');
    const zoomOut = find('.zoom-out');
    const zoomReset = find('.zoom-reset');
    const periodButtons = [...section.querySelectorAll('[data-years]')];
    const canvas = find('canvas');
    const instructions = find('.plot-instructions');
    instructions.id = section.id + '-plot-instructions';
    canvas.setAttribute('aria-describedby', instructions.id);
    canvas.setAttribute('aria-label', find('h2').textContent);
    const chart = createTimelineChart({
        canvas, resolution,
        axis: find('.plot-axis'),
        tooltip: find('.plot-tooltip'),
        description: find('.plot-description'),
    });
    find('.legend').replaceChildren(...phaseLegend());
    if (averaged) {
        find('.matrix-reading').textContent = monthly ? '最近月均' : '最近周均';
        find('.matrix-period').textContent = monthly ? '自然月' : '周起始日';
    }
    setupFullscreen(section, expandButton);

    let rows;
    let metrics;
    let prices;
    let firstIndex = 0;
    let lastIndex = 0;
    let renderFrame = 0;
    const presets = new Map();
    let showPrice = true;
    let logarithmic = true;

    function selectedPreset() {
        if (!rows || lastIndex !== rows.length - 1) return null;
        return periodButtons.find(button => presets.get(button) === firstIndex);
    }

    function render() {
        const visibleRows = rows.slice(firstIndex, lastIndex + 1);
        const start = formatDate(visibleRows[0]);
        const end = formatDate(visibleRows.at(-1));
        const dateRange = start === end ? end : start + ' – ' + end;
        subtitle.textContent = dateRange + ' · ' + number.format(visibleRows.length) + ' ' + unit;
        const activePreset = selectedPreset();
        for (const button of periodButtons) button.setAttribute('aria-pressed', String(button === activePreset));
        zoomIn.disabled = visibleRows.length <= 2;
        zoomOut.disabled = zoomReset.disabled = visibleRows.length === rows.length;

        let visiblePrices = visibleRows;
        if (averaged) {
            const startOfRange = visibleRows[0].time;
            const endOfRange = sampleEnd(visibleRows.at(-1).time, resolution);
            visiblePrices = prices.filter(({ time }) => time >= startOfRange && time < endOfRange);
        }
        const hasPrices = visiblePrices.some(row => row.price !== null);
        const priceVisible = showPrice && hasPrices;
        priceToggle.disabled = !hasPrices;
        priceLabel.textContent = hasPrices ? (averaged ? 'BTC 日收盘价' : 'BTC 价格') : 'BTC 价格暂不可用';
        priceToggle.setAttribute('aria-pressed', String(priceVisible));
        scaleButton.disabled = !priceVisible;
        scaleButton.setAttribute('aria-pressed', String(logarithmic));
        scaleButton.textContent = logarithmic ? '对数' : '线性';
        scaleButton.title = logarithmic ? '切换为线性比例' : '切换为对数比例';
        chart.render(visibleRows, metrics, priceVisible, visiblePrices, logarithmic ? 'log' : 'linear');
    }

    function updateRange(first, last) {
        firstIndex = first;
        lastIndex = last;
        if (!renderFrame) {
            renderFrame = requestAnimationFrame(() => {
                renderFrame = 0;
                render();
            });
        }
    }

    const range = createRangeControl({
        track: find('.range-track'),
        window: find('.range-window'),
        startHandle: find('.range-start'),
        endHandle: find('.range-end'),
        onChange: updateRange,
    });
    const zoomStep = 1.6;
    zoomIn.addEventListener('click', () => range.zoom(zoomStep));
    zoomOut.addEventListener('click', () => range.zoom(1 / zoomStep));
    zoomReset.addEventListener('click', () => range.reset());

    for (const control of periodButtons) {
        control.addEventListener('click', () => {
            const first = presets.get(control);
            const last = rows.length - 1;
            range.setRange(first, last);
            updateRange(first, last);
        });
    }
    priceToggle.addEventListener('click', () => {
        showPrice = !showPrice;
        render();
    });
    scaleButton.addEventListener('click', () => {
        logarithmic = !logarithmic;
        render();
    });

    return (sourceRows, sourceMetrics, sourcePrices = []) => {
        const preset = selectedPreset();
        const startTime = rows?.[firstIndex].time;
        const endTime = rows?.[lastIndex].time;
        rows = sourceRows;
        metrics = sourceMetrics;
        prices = sourcePrices;
        range.setRows(rows, time => sampleEnd(time, resolution));
        find('.range-first-date').textContent = formatDate(rows[0]);
        find('.range-last-date').textContent = formatDate(rows.at(-1));
        for (const control of periodButtons) {
            presets.set(control, presetStart(rows, Number(control.dataset.years), monthly));
            control.disabled = false;
        }
        // Presets follow the latest date. A manually selected window stays on the same dates.
        firstIndex = 0;
        lastIndex = rows.length - 1;
        if (preset) {
            firstIndex = presets.get(preset);
        } else if (startTime !== undefined) {
            const first = rows.findIndex(row => row.time >= startTime);
            const last = rows.findLastIndex(row => row.time <= endTime);
            if (first >= 0 && first < last) {
                firstIndex = first;
                lastIndex = last;
            }
        }
        range.setRange(firstIndex, lastIndex);
        expandButton.disabled = false;
        metricLabels(find('.matrix-labels'), metrics, rows.at(-1).values);
        matrix.hidden = false;
        render();
    };
}

const showDailyChart = mountChart(byId('timeline'), 'daily');
const showMonthlyChart = mountChart(byId('monthly'), 'monthly');
const showWeeklyChart = mountChart(byId('weekly'), 'weekly');
const signalTable = createSignalTable({
    table: byId('table'),
    count: byId('table-count'),
    previous: byId('table-previous'),
    next: byId('table-next'),
});
const frequencies = [...document.querySelectorAll('[data-granularity]')];
const tableNote = byId('table-frequency-note');
const sectionLinks = [...document.querySelectorAll('.side-nav a')];

function syncNavigation() {
    const current = sectionLinks.find(link => link.hash === location.hash) ?? sectionLinks[0];
    for (const link of sectionLinks) {
        if (link === current) link.setAttribute('aria-current', 'location');
        else link.removeAttribute('aria-current');
    }
}

let currentData = null;
let frequency = 'daily';
let checking = false;
let lastCheck = 0;
let feedbackTimer;
const refreshInterval = 30 * 60_000;

function renderTable() {
    const { rows, weekly, weeklyAverage, metrics } = currentData;
    const views = {
        daily: { rows, note: '按 UTC 日期倒序排列' },
        weekly: { rows: weekly, note: '每周取最后一条日记录' },
        'weekly-average': { rows: weeklyAverage, note: 'UTC 周一至周日的有效日评分均值' },
    };
    const view = views[frequency];
    tableNote.textContent = view.note;
    signalTable.render(view.rows, metrics, frequency);
}

for (const button of frequencies) {
    button.addEventListener('click', () => {
        frequency = button.dataset.granularity;
        for (const option of frequencies) option.setAttribute('aria-pressed', String(option === button));
        renderTable();
    });
}

function displayTimeline(data) {
    const initial = !currentData;
    const { csv, rows, monthly, weeklyAverage, metrics, prices } = data;
    currentData = data;
    renderSummary(rows.at(-1), metrics);
    const download = byId('download-signals');
    if (download.protocol === 'blob:') URL.revokeObjectURL(download.href);
    download.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    for (const part of document.querySelectorAll('[data-after-load]')) part.hidden = false;
    chartStatus.hidden = true;
    showDailyChart(rows, metrics);
    showMonthlyChart(monthly, metrics, prices);
    showWeeklyChart(weeklyAverage, metrics, prices);
    renderTable();
    if (initial) {
        const target = document.getElementById(location.hash.slice(1));
        if (target?.matches('[data-after-load]')) target.scrollIntoView();
    }
}

async function refresh(manual = false) {
    if (checking) return;
    checking = true;
    clearTimeout(feedbackTimer);
    refreshButton.disabled = true;
    refreshButton.textContent = '检查中…';
    retry.hidden = true;
    statusMessage.textContent = '正在加载信号数据…';

    let feedback = '刷新数据';
    try {
        const data = await loadTimeline(currentData, manual);
        const changed = data !== currentData;
        if (changed) displayTimeline(data);
        if (manual) feedback = changed ? '已更新' : '暂无更新';
        refreshStatus.hidden = !hasRecentGap(data.rows);
        refreshStatus.textContent = '近 14 天的日线数据尚未齐全，稍后将自动检查。';
    } catch (error) {
        if (currentData) {
            refreshStatus.textContent = '刷新失败，正在显示上次加载的数据。';
            refreshStatus.hidden = false;
        } else {
            statusMessage.textContent = '无法加载日线信号，请重试。';
            retry.hidden = false;
        }
        console.warn('Block Horizon:', error.message);
    } finally {
        checking = false;
        lastCheck = Date.now();
        refreshButton.disabled = false;
        refreshButton.textContent = feedback;
        if (manual) feedbackTimer = setTimeout(() => { refreshButton.textContent = '刷新数据'; }, 3500);
    }
}

function checkOnReturn() {
    if (!document.hidden && Date.now() - lastCheck >= 60_000) refresh();
}

window.addEventListener('hashchange', syncNavigation);
syncNavigation();
retry.addEventListener('click', () => refresh(true));
refreshButton.addEventListener('click', () => refresh(true));
document.addEventListener('visibilitychange', checkOnReturn);
window.addEventListener('pageshow', checkOnReturn);
window.addEventListener('online', () => refresh());
setInterval(() => {
    if (!document.hidden) refresh();
}, refreshInterval);
refresh();
