import { describe, expect, it } from 'vitest';

import {
	type DisplayMetrics,
	inferCoordinateSpace,
	normalizePoint,
	toLogicalPoint,
	toLogicalRect,
} from '../computer/driver.js';

const RETINA_PRIMARY: DisplayMetrics = {
	displayId: '1',
	index: 1,
	primary: true,
	logicalWidth: 1440,
	logicalHeight: 900,
	physicalWidth: 2880,
	physicalHeight: 1800,
	scaleFactor: 2,
	originX: 0,
	originY: 0,
};

const EXTERNAL_SECONDARY: DisplayMetrics = {
	displayId: '2',
	index: 2,
	primary: false,
	logicalWidth: 1920,
	logicalHeight: 1080,
	physicalWidth: 3840,
	physicalHeight: 2160,
	scaleFactor: 2,
	originX: 1440,
	originY: -180,
};

describe('Computer coordinate normalization & HiDPI scaling', () => {
	it('auto-detects normalized [0..1] vs logical coordinates', () => {
		expect(inferCoordinateSpace(0.5, 0.25)).toBe('normalized');
		expect(inferCoordinateSpace(0, 1)).toBe('normalized');
		expect(inferCoordinateSpace(720, 450)).toBe('logical');
		expect(inferCoordinateSpace(0.5, 0.5, 'logical')).toBe('logical');
	});

	it('converts normalized [0..1] coordinates to logical coordinates without Retina 2x drift', () => {
		const center = toLogicalPoint(0.5, 0.5, RETINA_PRIMARY, 'normalized');
		expect(center).toEqual({ x: 720, y: 450 });

		// Clamping out-of-range normalized coords
		expect(toLogicalPoint(-0.2, 1.4, RETINA_PRIMARY, 'normalized')).toEqual({
			x: 0,
			y: 900,
		});
	});

	it('divides physical Retina backing pixels by scaleFactor', () => {
		const logical = toLogicalPoint(1440, 900, RETINA_PRIMARY, 'physical');
		expect(logical).toEqual({ x: 720, y: 450 });
	});

	it('applies multi-display origin offsets for secondary displays', () => {
		const pt = toLogicalPoint(0.5, 0.5, EXTERNAL_SECONDARY, 'normalized');
		expect(pt).toEqual({ x: 1440 + 960, y: -180 + 540 });

		const back = normalizePoint(pt.x, pt.y, EXTERNAL_SECONDARY, 'logical');
		expect(back.x).toBeCloseTo(0.5, 4);
		expect(back.y).toBeCloseTo(0.5, 4);
	});

	it('converts normalized and physical rectangles to logical rectangles', () => {
		expect(
			toLogicalRect({ x: 0.25, y: 0.5, width: 0.5, height: 0.25 }, RETINA_PRIMARY, 'normalized'),
		).toEqual({
			x: 360,
			y: 450,
			width: 720,
			height: 225,
		});

		expect(
			toLogicalRect({ x: 200, y: 400, width: 1000, height: 600 }, RETINA_PRIMARY, 'physical'),
		).toEqual({
			x: 100,
			y: 200,
			width: 500,
			height: 300,
		});
	});
});
