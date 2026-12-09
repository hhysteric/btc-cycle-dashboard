import { phaseFor } from './data.js?v=20261209c';

const day = 86_400_000;
const week = 7 * day;
const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const score = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 });
const utcDate = time => new Date(time).toISOString().slice(0, 10);

export function sampleEnd(time, resolution) {
    if (resolution === 'daily') return time + day;
    if (resolution === 'weekly') return time + week;
    const date = new Date(time);
    return date.setUTCMonth(date.getUTCMonth() + 1, 1);
}

function sampleLabel(sample, resolution) {
    if (resolution === 'weekly') return `${sample.date} – ${utcDate(sample.time + week - day)} UTC`;
    if (resolution === 'monthly') return `${sample.date.slice(0, 7)} UTC`;
    return `${sample.date} UTC`;
}

function columnAt(columns, x) {
    let first = 0;
    let end = columns.length;
    while (first < end) {
        const middle = (first + end) >>> 1;
        if (columns[middle].right <= x) first = middle + 1;
        else end = middle;
    }
    return columns[first]?.left <= x ? first : -1;
}

function renderAxis(axis, rows, columns, width, resolution) {
    const days = (rows.at(-1).time - rows[0].time) / day;
    const dayLabels = resolution !== 'monthly' && days < 90;
    const shortRange = days <= 2 * 366;
    const labelFor = ({ date }) => {
        if (dayLabels) return date.slice(5).replace('-', '.');
        if (shortRange) return date.slice(0, 7).replace('-', '.');
        return date.slice(0, 4);
    };
    const first = labelFor(rows[0]);
    const last = labelFor(rows.at(-1));
    const minGap = shortRange ? 76 : 53;
    const ticks = [{ label: first, x: 0, transform: 'none' }];
    let previousLabel = first;
    let previousX = 0;

    rows.forEach((row, index) => {
        const label = labelFor(row);
        if (label === previousLabel) return;
        previousLabel = label;
        const x = columns[index].left;
        if (x - previousX < minGap || width - x < (shortRange ? minGap : 14)) return;
        if (shortRange && label === last) return;
        ticks.push({ label, x });
        previousX = x;
    });
    if (shortRange && last !== first && width >= minGap) ticks.push({ label: last, x: width, transform: 'translateX(-100%)' });

    axis.replaceChildren(...ticks.map(({ label, x, transform }) => {
        const tick = axis.ownerDocument.createElement('span');
        tick.className = 'axis-tick';
        tick.textContent = label;
        tick.style.left = `${100 * x / width}%`;
        if (transform) tick.style.transform = transform;
        return tick;
    }));
}

function drawPrice(context, rows, firstTime, endTime, xForTime, height, scale) {
    const points = [];
    let min = Infinity;
    let max = -Infinity;
    for (const { time, price } of rows) {
        if (time >= firstTime && time < endTime && Number.isFinite(price) && price > 0) {
            const value = scale === 'linear' ? price : Math.log10(price);
            points.push({ x: xForTime(time + day / 2), value });
            min = Math.min(min, value);
            max = Math.max(max, value);
        }
    }
    if (points.length < 2) return;

    const padding = 5;
    context.save();
    context.beginPath();
    points.forEach(({ x, value }, index) => {
        const ratio = max === min ? 0.5 : (value - min) / (max - min);
        const y = height - padding - ratio * (height - 2 * padding);
        if (index === 0) context.moveTo(x, y);
        else context.lineTo(x, y);
    });
    context.lineJoin = 'round';
    context.lineCap = 'round';
    context.lineWidth = 3.5;
    context.strokeStyle = '#111723b3';
    context.stroke();
    context.lineWidth = 1.6;
    context.strokeStyle = '#ffc16c';
    context.stroke();
    context.restore();
}

export function createTimelineChart({ canvas, axis, tooltip, description, resolution = 'monthly' }) {
    const document = canvas.ownerDocument;
    const frame = canvas.parentElement;
    const context = canvas.getContext('2d');
    const backingCanvas = document.createElement('canvas');
    const backing = backingCanvas.getContext('2d');
    let rows = [];
    let metrics = [];
    let showPrice = false;
    let priceScale = 'log';
    let priceRows = [];
    let pricesByTime = new Map();
    let layout = null;
    let selection = null;

    function selectionPoint() {
        if (selection.pointer) {
            return { x: selection.pointer.x * layout.width, y: selection.pointer.y * layout.height };
        }
        return { x: layout.columns[selection.column].center, y: (selection.row + 0.5) * layout.rowHeight };
    }

    function paintSelection() {
        if (!layout) return;
        const { width, height, columns, rowHeight } = layout;
        context.drawImage(backingCanvas, 0, 0, width, height);
        if (!selection) return;

        const column = columns[selection.column];
        if (column) {
            const y = selection.row * rowHeight;
            const outlineWidth = Math.min(width, Math.max(4, column.right - column.left));
            const x = Math.max(0, Math.min(width - outlineWidth, column.center - outlineWidth / 2));
            context.strokeStyle = '#f8fbff';
            context.lineWidth = 1;
            context.strokeRect(x + 0.5, y + 0.5, outlineWidth - 1, rowHeight - 1);
        }

        const point = selectionPoint();
        context.save();
        context.beginPath();
        context.moveTo(point.x, 0);
        context.lineTo(point.x, height);
        context.moveTo(0, point.y);
        context.lineTo(width, point.y);
        context.strokeStyle = '#0d1421b8';
        context.lineWidth = 3;
        context.stroke();
        context.setLineDash([4, 3]);
        context.strokeStyle = '#f8fbffe0';
        context.lineWidth = 1;
        context.stroke();
        context.restore();
    }

    function tooltipText(className, text, tag = 'div') {
        const element = document.createElement(tag);
        element.className = className;
        element.textContent = text;
        return element;
    }

    function showSelection(announce = false) {
        if (!layout || !selection) return;
        const { row, column } = selection;
        const sample = rows[column];
        if (!sample) {
            tooltip.hidden = true;
            return;
        }
        const metric = metrics[row];
        const value = sample.values[metric.key];
        const phase = phaseFor(value);
        const aggregated = resolution !== 'daily';
        const period = sampleLabel(sample, resolution);
        const point = selectionPoint();
        const elapsedDays = point.x / layout.width * layout.duration / day;
        const priceTime = aggregated ? layout.firstTime + Math.floor(elapsedDays + 1e-9) * day : sample.time;
        const price = showPrice ? pricesByTime.get(priceTime) : undefined;
        let priceLabel = '';
        if (price !== undefined) {
            priceLabel = aggregated
                ? `${utcDate(priceTime)} BTC 收盘 ${usd.format(price)}`
                : `BTC ${usd.format(price)}`;
        }
        const scoreLabel = phase ? `${score.format(value)} / 100` : '—';
        const phaseLabel = phase?.label ?? '暂无数据';
        const reading = tooltipText('tooltip-reading', '');
        const phaseElement = tooltipText('tooltip-phase', phaseLabel, 'span');
        if (phase) {
            phaseElement.dataset.phase = phase.id;
            phaseElement.style.setProperty('--phase-color', phase.color);
        }
        reading.append(tooltipText('tooltip-value', scoreLabel, 'span'), phaseElement);
        tooltip.replaceChildren(
            tooltipText('tooltip-date', period),
            tooltipText('tooltip-name', metric.name),
            reading,
        );
        if (priceLabel) tooltip.append(tooltipText('tooltip-price', priceLabel));
        tooltip.hidden = false;

        const gap = 12;
        const inset = 4;
        const x = canvas.offsetLeft + point.x;
        const y = canvas.offsetTop + point.y;
        const right = frame.clientWidth - tooltip.offsetWidth - inset;
        const bottom = frame.clientHeight - tooltip.offsetHeight - inset;
        const preferredX = x + gap <= right ? x + gap : x - gap - tooltip.offsetWidth;
        tooltip.style.left = `${Math.max(inset, Math.min(right, preferredX))}px`;
        tooltip.style.top = `${Math.max(inset, Math.min(bottom, y - tooltip.offsetHeight / 2))}px`;

        if (announce) {
            const valueLabel = phase ? `${scoreLabel}，${phaseLabel}` : phaseLabel;
            description.textContent = `${period}，${metric.name}，${valueLabel}${priceLabel ? `，${priceLabel}` : ''}`;
        }
    }

    function draw() {
        const { width, height } = canvas.getBoundingClientRect();
        if (!width || !height) return;
        const ratio = document.defaultView.devicePixelRatio || 1;
        const pixelWidth = Math.round(width * ratio);
        const pixelHeight = Math.round(height * ratio);
        canvas.width = backingCanvas.width = pixelWidth;
        canvas.height = backingCanvas.height = pixelHeight;
        context.setTransform(pixelWidth / width, 0, 0, pixelHeight / height, 0, 0);
        backing.setTransform(pixelWidth / width, 0, 0, pixelHeight / height, 0, 0);
        backing.fillStyle = '#121a2a';
        backing.fillRect(0, 0, width, height);

        if (!rows.length || !metrics.length) {
            axis.replaceChildren();
            context.drawImage(backingCanvas, 0, 0, width, height);
            layout = null;
            return;
        }

        const firstTime = rows[0].time;
        const endTime = sampleEnd(rows.at(-1).time, resolution);
        const duration = endTime - firstTime;
        const xForTime = time => (time - firstTime) * width / duration;
        const columns = rows.map(({ time }) => {
            const left = xForTime(time);
            const right = xForTime(sampleEnd(time, resolution));
            return { left, right, center: (left + right) / 2 };
        });
        const rowHeight = height / metrics.length;
        const pixelSize = width / pixelWidth;
        const snap = x => Math.round(x / pixelSize) * pixelSize;

        rows.forEach(({ values }, column) => {
            const { left, right } = columns[column];
            const span = right - left;
            // A zoomed-out daily slot can be narrower than a device pixel. Snap its
            // draw bounds to preserve solid phase colors while keeping exact hit bounds.
            const gap = span >= 2 * pixelSize ? Math.min(1, span * 0.14) : 0;
            const x = snap(left + gap / 2);
            const end = snap(right - gap / 2);
            if (end <= x) return;
            metrics.forEach(({ key }, row) => {
                const phase = phaseFor(values[key]);
                if (!phase) return;
                backing.fillStyle = phase.color;
                backing.fillRect(x, row * rowHeight, end - x, rowHeight - 1);
            });
        });
        if (showPrice) drawPrice(backing, priceRows, firstTime, endTime, xForTime, height, priceScale);

        layout = { width, height, columns, rowHeight, firstTime, duration };
        renderAxis(axis, rows, columns, width, resolution);
        paintSelection();
        showSelection();
    }

    function select(row, column, input, pointer = null) {
        if (!pointer && selection?.row === row && selection.column === column && selection.input === input) return;
        selection = { row, column, input, pointer };
        paintSelection();
        showSelection(input === 'keyboard');
    }

    function dismiss() {
        selection = null;
        tooltip.hidden = true;
        tooltip.replaceChildren();
        description.textContent = '';
        paintSelection();
    }

    function inspectPointer(event) {
        if (!layout) return;
        const { left, top } = canvas.getBoundingClientRect();
        const x = event.clientX - left;
        const y = event.clientY - top;
        const row = Math.floor(y / layout.rowHeight);
        const column = columnAt(layout.columns, x);
        if (x < 0 || x >= layout.width || row < 0 || row >= metrics.length) {
            if (selection?.input !== 'keyboard') dismiss();
            return;
        }
        const pointer = { x: x / layout.width, y: y / layout.height };
        select(row, column, event.pointerType === 'touch' ? 'touch' : 'pointer', pointer);
    }

    canvas.addEventListener('pointermove', event => {
        if (event.pointerType !== 'touch') inspectPointer(event);
    });
    canvas.addEventListener('pointerup', event => {
        if (event.pointerType === 'touch') inspectPointer(event);
    });
    canvas.addEventListener('pointerleave', () => {
        if (selection?.input === 'pointer') dismiss();
    });
    document.addEventListener('pointerdown', event => {
        if (selection?.input === 'touch' && event.target !== canvas) dismiss();
    });
    canvas.addEventListener('focus', () => {
        if (layout && !selection && canvas.matches(':focus-visible')) select(0, rows.length - 1, 'keyboard');
    });
    canvas.addEventListener('blur', () => {
        if (selection?.input === 'keyboard') dismiss();
    });
    canvas.addEventListener('keydown', event => {
        if (!layout) return;
        let row = selection?.row ?? 0;
        let column = selection?.column >= 0 ? selection.column : rows.length - 1;

        switch (event.key) {
            case 'ArrowUp': row = Math.max(0, row - 1); break;
            case 'ArrowDown': row = Math.min(metrics.length - 1, row + 1); break;
            case 'ArrowLeft': column = Math.max(0, column - 1); break;
            case 'ArrowRight': column = Math.min(rows.length - 1, column + 1); break;
            case 'Home': column = 0; break;
            case 'End': column = rows.length - 1; break;
            case 'Escape':
                if (selection) dismiss();
                return;
            default: return;
        }

        event.preventDefault();
        select(row, column, 'keyboard');
    });

    new ResizeObserver(draw).observe(canvas);

    return {
        render(nextRows, nextMetrics, nextShowPrice, nextPriceRows = nextRows, nextPriceScale = 'log') {
            dismiss();
            rows = nextRows;
            metrics = nextMetrics;
            showPrice = nextShowPrice;
            priceScale = nextPriceScale;
            priceRows = nextPriceRows;
            pricesByTime = new Map();
            if (showPrice) {
                for (const { time, price } of priceRows) {
                    if (Number.isFinite(price) && price > 0) pricesByTime.set(time, price);
                }
            }
            draw();
        },
        clear() {
            dismiss();
            rows = [];
            metrics = [];
            priceRows = [];
            pricesByTime.clear();
            draw();
        },
    };
}
