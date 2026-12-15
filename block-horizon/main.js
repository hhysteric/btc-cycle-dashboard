import { PHASES, loadTimeline, phaseFor } from './data.js?v=20261209c';
import { createTimelineChart, sampleEnd } from './chart.js?v=20261209c';
import { createRangeControl } from './range.js?v=20261215';
import { createSignalTable } from './table.js?v=20261209c';

const byId = id => document.getElementById(id);
const number = new Intl.NumberFormat('zh-CN');
const score = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 });
const chartStatus = byId('chart-status');
const statusMessage = byId('status-message');
const retry = byId('retry');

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

    function render() {
        const visibleRows = rows.slice(firstIndex, lastIndex + 1);
        const start = formatDate(visibleRows[0]);
        const end = formatDate(visibleRows.at(-1));
        const dateRange = start === end ? end : start + ' – ' + end;
        subtitle.textContent = dateRange + ' · ' + number.format(visibleRows.length) + ' ' + unit;
        const activePreset = lastIndex === rows.length - 1 && periodButtons.find(button => presets.get(button) === firstIndex);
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
        rows = sourceRows;
        metrics = sourceMetrics;
        prices = sourcePrices;
        firstIndex = 0;
        lastIndex = rows.length - 1;
        range.setRows(rows, time => sampleEnd(time, resolution));
        find('.range-first-date').textContent = formatDate(rows[0]);
        find('.range-last-date').textContent = formatDate(rows.at(-1));
        for (const control of periodButtons) {
            presets.set(control, presetStart(rows, Number(control.dataset.years), monthly));
            control.disabled = false;
        }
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

async function initialize() {
    chartStatus.hidden = false;
    retry.hidden = true;
    statusMessage.textContent = '正在加载信号数据…';

    let data;
    try {
        data = await loadTimeline();
    } catch (error) {
        statusMessage.textContent = '无法加载日线信号，请重试。';
        retry.hidden = false;
        console.warn('Block Horizon:', error.message);
        return;
    }

    const { csv, rows, monthly, weekly, weeklyAverage, metrics, prices } = data;
    renderSummary(rows.at(-1), metrics);
    byId('download-signals').href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    for (const part of document.querySelectorAll('[data-after-load]')) part.hidden = false;
    chartStatus.hidden = true;
    showDailyChart(rows, metrics);
    showMonthlyChart(monthly, metrics, prices);
    showWeeklyChart(weeklyAverage, metrics, prices);
    signalTable.render(rows, metrics, 'daily');

    const views = {
        daily: { rows, note: '按 UTC 日期倒序排列' },
        weekly: { rows: weekly, note: '每周取最后一条日记录' },
        'weekly-average': { rows: weeklyAverage, note: 'UTC 周一至周日的有效日评分均值' },
    };
    for (const button of frequencies) {
        button.addEventListener('click', () => {
            for (const frequency of frequencies) frequency.setAttribute('aria-pressed', String(frequency === button));
            const granularity = button.dataset.granularity;
            const view = views[granularity];
            tableNote.textContent = view.note;
            signalTable.render(view.rows, metrics, granularity);
        });
    }

    const target = document.getElementById(location.hash.slice(1));
    if (target?.matches('[data-after-load]')) target.scrollIntoView();
}

window.addEventListener('hashchange', syncNavigation);
syncNavigation();
retry.addEventListener('click', initialize);
initialize();
