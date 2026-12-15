const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
const touchSlop = 4;

function positionsFor(rows, endOfSample) {
    const times = rows.map(({ time, date }) => Number.isFinite(time) ? time : Date.parse(date));
    if (times.length && times.every((time, index) => Number.isFinite(time) && (index === 0 || time > times[index - 1]))) {
        const boundaries = endOfSample ? times.map(time => endOfSample(time)) : times;
        const duration = boundaries.at(-1) - times[0];
        if (duration > 0 && boundaries.every((time, index) => Number.isFinite(time) && time >= times[index] && (index === 0 || time > boundaries[index - 1]))) {
            const normalize = time => (time - times[0]) / duration;
            return { starts: times.map(normalize), ends: boundaries.map(normalize) };
        }
    }
    const indices = rows.map((_, index) => index / Math.max(1, rows.length - 1));
    return { starts: indices, ends: indices };
}

function nearestIndex(positions, position) {
    let low = 0;
    let high = positions.length - 1;
    while (low < high) {
        const middle = (low + high) >>> 1;
        if (positions[middle] < position) low = middle + 1;
        else high = middle;
    }
    if (low > 0 && position - positions[low - 1] < positions[low] - position) return low - 1;
    return low;
}

export function createRangeControl({ track, window: selection, startHandle, endHandle, onChange }) {
    const view = track.ownerDocument.defaultView;
    let rows = [];
    let positions = { starts: [], ends: [] };
    let start = 0;
    let end = 0;
    let drag = null;
    let frame = null;

    function render() {
        const left = positions.starts[start] ?? 0;
        const right = rows.length === 1 ? 1 : positions.ends[end] ?? 0;
        selection.style.left = `${left * 100}%`;
        selection.style.width = `${(right - left) * 100}%`;
        const disabled = rows.length <= 2;
        track.setAttribute('aria-disabled', String(disabled));
        for (const [handle, current, min, max] of [
            [startHandle, start, 0, Math.max(0, end - 1)],
            [endHandle, end, Math.min(rows.length - 1, start + 1), rows.length - 1],
        ]) {
            handle.tabIndex = disabled ? -1 : 0;
            handle.setAttribute('aria-disabled', String(disabled));
            handle.setAttribute('aria-valuemin', String(Math.max(0, min)));
            handle.setAttribute('aria-valuemax', String(Math.max(0, max)));
            handle.setAttribute('aria-valuenow', String(current));
            handle.setAttribute('aria-valuetext', rows[current]?.date ?? '暂无日期');
        }
    }

    function update(first, last, notify = false) {
        const lastIndex = rows.length - 1;
        const nextStart = clamp(Math.round(first), 0, Math.max(0, lastIndex - 1));
        const nextEnd = clamp(Math.round(last), rows.length >= 2 ? nextStart + 1 : 0, Math.max(0, lastIndex));
        const changed = start !== nextStart || end !== nextEnd;
        start = nextStart;
        end = nextEnd;
        if (changed) {
            render();
            if (notify) onChange(start, end);
        }
    }

    function moveWindow(first, count) {
        const nextStart = clamp(Math.round(first), 0, rows.length - count);
        update(nextStart, nextStart + count - 1, true);
    }

    function pointerPosition(clientX, bounds) {
        return clamp((clientX - bounds.left) / bounds.width, 0, 1);
    }

    function applyDrag() {
        if (!drag) return;
        if (drag.recenter) {
            const interaction = drag;
            interaction.recenter = false;
            const count = end - start + 1;
            moveWindow(nearestIndex(positions.starts, interaction.origin) - (count - 1) / 2, count);
            if (drag !== interaction) return;
            interaction.start = start;
            interaction.end = end;
        }
        const initialIndex = drag.mode === 'end' ? drag.end : drag.start;
        const handlePositions = drag.mode === 'end' ? positions.ends : positions.starts;
        const next = nearestIndex(handlePositions, handlePositions[initialIndex] + drag.position - drag.origin);
        if (drag.mode === 'start') update(Math.min(next, end - 1), end, true);
        else if (drag.mode === 'end') update(start, Math.max(next, start + 1), true);
        else moveWindow(next, drag.end - drag.start + 1);
    }

    function stopDrag() {
        if (frame !== null) view.cancelAnimationFrame(frame);
        frame = null;
        const pointerId = drag?.pointerId;
        drag = null;
        if (pointerId !== undefined && track.hasPointerCapture(pointerId)) track.releasePointerCapture(pointerId);
    }

    track.addEventListener('pointerdown', event => {
        if (rows.length <= 2 || drag || event.button !== 0 || !event.isPrimary) return;
        const bounds = track.getBoundingClientRect();
        if (!bounds.width) return;
        const position = pointerPosition(event.clientX, bounds);
        const startHit = startHandle.contains(event.target);
        const endHit = endHandle.contains(event.target);
        const mode = startHit ? 'start' : endHit ? 'end' : 'pan';
        event.preventDefault();
        if (startHit) startHandle.focus({ preventScroll: true });
        if (endHit) endHandle.focus({ preventScroll: true });
        drag = {
            pointerId: event.pointerId, mode, bounds, origin: position, position, start, end,
            recenter: !selection.contains(event.target),
            active: event.pointerType !== 'touch',
            clientX: event.clientX,
            clientY: event.clientY,
        };
        track.setPointerCapture(event.pointerId);
        if (drag.active && drag.recenter) applyDrag();
    });

    track.addEventListener('pointermove', event => {
        if (drag?.pointerId !== event.pointerId) return;
        if (!drag.active) {
            const dx = Math.abs(event.clientX - drag.clientX);
            const dy = Math.abs(event.clientY - drag.clientY);
            if (dx < touchSlop || dx < dy) return;
            drag.active = true;
        }
        drag.position = pointerPosition(event.clientX, drag.bounds);
        if (frame !== null) return;
        frame = view.requestAnimationFrame(() => {
            frame = null;
            applyDrag();
        });
    });

    track.addEventListener('pointerup', event => {
        if (drag?.pointerId !== event.pointerId) return;
        if (drag.active) {
            drag.position = pointerPosition(event.clientX, drag.bounds);
            applyDrag();
        } else if (drag.recenter && Math.hypot(event.clientX - drag.clientX, event.clientY - drag.clientY) < touchSlop) {
            applyDrag();
        }
        stopDrag();
    });

    for (const eventName of ['pointercancel', 'lostpointercapture']) {
        track.addEventListener(eventName, event => {
            if (drag?.pointerId === event.pointerId) stopDrag();
        });
    }

    for (const [handle, isStart] of [[startHandle, true], [endHandle, false]]) {
        handle.setAttribute('role', 'slider');
        handle.setAttribute('aria-orientation', 'horizontal');
        handle.addEventListener('keydown', event => {
            if (rows.length <= 2) return;
            const current = isStart ? start : end;
            const min = isStart ? 0 : start + 1;
            const max = isStart ? end - 1 : rows.length - 1;
            const page = Math.max(1, Math.round(rows.length / 10));
            let next = current;
            switch (event.key) {
                case 'ArrowLeft': case 'ArrowDown': next -= 1; break;
                case 'ArrowRight': case 'ArrowUp': next += 1; break;
                case 'PageDown': next -= page; break;
                case 'PageUp': next += page; break;
                case 'Home': next = min; break;
                case 'End': next = max; break;
                default: return;
            }
            event.preventDefault();
            next = clamp(next, min, max);
            if (isStart) update(next, end, true);
            else update(start, next, true);
        });
    }

    render();
    return {
        setRows(nextRows, endOfSample) {
            stopDrag();
            rows = nextRows;
            positions = positionsFor(rows, endOfSample);
            start = 0;
            end = Math.max(0, rows.length - 1);
            render();
        },
        setRange(first, last) {
            if (Number.isFinite(first) && Number.isFinite(last)) update(first, last);
        },
        zoom(factor) {
            if (!Number.isFinite(factor) || factor <= 0 || factor === 1 || rows.length <= 2) return;
            const exactCount = (end - start + 1) / factor;
            const roundedCount = factor > 1 ? Math.floor(exactCount) : Math.ceil(exactCount);
            const count = clamp(roundedCount, 2, rows.length);
            moveWindow((start + end - count + 1) / 2, count);
        },
        reset() {
            update(0, rows.length - 1, true);
        },
    };
}
