import { phaseFor } from './data.js?v=20261229';

const pageSize = 20;
const number = new Intl.NumberFormat('zh-CN');
const scoreNumber = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2, useGrouping: false });
const granularityLabels = new Map([
    ['daily', { date: '日期（UTC）', unit: '日度' }],
    ['weekly', { date: '周内末次采样（UTC）', unit: '周度' }],
    ['weekly-average', { date: '周起始日（UTC）', unit: '周均' }],
]);

export function createSignalTable({ table, count, previous, next }) {
    const document = table.ownerDocument;
    const head = table.tHead ?? table.createTHead();
    const body = table.tBodies[0] ?? table.createTBody();
    let rows = [];
    let metrics = [];
    let labels = granularityLabels.get('daily');
    let page = 0;

    function drawHeader() {
        const row = document.createElement('tr');
        const date = document.createElement('th');
        date.className = 'table-date';
        date.scope = 'col';
        date.textContent = labels.date;
        row.append(date);

        for (const metric of metrics) {
            const header = document.createElement('th');
            header.scope = 'col';
            header.textContent = metric.label;
            header.title = metric.name;
            row.append(header);
        }
        head.replaceChildren(row);
    }

    function createRow(sample) {
        const row = document.createElement('tr');
        const date = document.createElement('th');
        const time = document.createElement('time');
        date.className = 'table-date';
        date.scope = 'row';
        time.dateTime = sample.date;
        time.textContent = sample.date;
        date.append(time);
        row.append(date);

        for (const { key } of metrics) {
            const cell = document.createElement('td');
            const value = sample.values[key];
            const phase = phaseFor(value);
            if (phase) {
                const score = document.createElement('span');
                score.className = 'table-score';
                score.dataset.phase = phase.id;
                score.style.setProperty('--phase-color', phase.color);
                score.title = phase.label;
                score.textContent = scoreNumber.format(value);
                cell.setAttribute('aria-label', `${score.textContent}，${phase.label}`);
                cell.append(score);
            } else {
                cell.textContent = '—';
                cell.setAttribute('aria-label', '暂无数据');
            }
            row.append(cell);
        }
        return row;
    }

    function drawPage() {
        const total = rows.length;
        const start = page * pageSize;
        const end = Math.min(start + pageSize, total);
        const { unit } = labels;

        const pageRows = [];
        for (let index = start; index < end; index += 1) {
            pageRows.push(createRow(rows[total - 1 - index]));
        }
        if (!total) {
            const row = document.createElement('tr');
            const cell = document.createElement('td');
            cell.colSpan = metrics.length + 1;
            cell.textContent = `暂无${unit}记录`;
            row.append(cell);
            pageRows.push(row);
        }
        body.replaceChildren(...pageRows);

        previous.disabled = page === 0;
        next.disabled = end >= total;
        count.textContent = total
            ? `第 ${number.format(page + 1)} / ${number.format(Math.ceil(total / pageSize))} 页 · 第 ${number.format(start + 1)}–${number.format(end)} 条 · 共 ${number.format(total)} 条${unit}记录`
            : `共 0 条${unit}记录`;
    }

    previous.disabled = true;
    next.disabled = true;
    previous.addEventListener('click', () => {
        if (previous.disabled) return;
        page -= 1;
        drawPage();
    });
    next.addEventListener('click', () => {
        if (next.disabled) return;
        page += 1;
        drawPage();
    });

    return {
        render(nextRows, nextMetrics, granularity) {
            rows = nextRows;
            metrics = nextMetrics;
            const nextLabels = granularityLabels.get(granularity) ?? granularityLabels.get('daily');
            const lastPage = Math.max(0, Math.ceil(rows.length / pageSize) - 1);
            page = labels === nextLabels ? Math.min(page, lastPage) : 0;
            labels = nextLabels;
            drawHeader();
            drawPage();
        },
    };
}
