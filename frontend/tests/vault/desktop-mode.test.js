import { afterEach, describe, expect, it } from 'vitest';
import { desktopModeSteps, inDesktopMode, showDesktopModeHint } from '../../js/vault/desktop-mode.js';

const phone = { screenWidth: 412, screenHeight: 915, landscape: false, finePointer: false };

describe('desktop mode on a phone', () => {
    it('spots a phone laid out at desktop width', () => {
        expect(inDesktopMode({ ...phone, layoutWidth: 980 })).toBe(true);
        expect(
            inDesktopMode({
                screenWidth: 390,
                screenHeight: 844,
                landscape: false,
                layoutWidth: 980,
                finePointer: false,
            }),
        ).toBe(true);
        // iPhones report the portrait size even when turned; sideways, 980px is barely shrunk.
        expect(
            inDesktopMode({
                screenWidth: 390,
                screenHeight: 844,
                landscape: true,
                layoutWidth: 980,
                finePointer: false,
            }),
        ).toBe(false);
    });

    it('leaves normal phones, landscape phones, tablets and desktops alone', () => {
        expect(inDesktopMode({ ...phone, layoutWidth: 412 })).toBe(false);
        expect(
            inDesktopMode({
                screenWidth: 915,
                screenHeight: 412,
                landscape: true,
                layoutWidth: 980,
                finePointer: false,
            }),
        ).toBe(false);
        expect(
            inDesktopMode({
                screenWidth: 1024,
                screenHeight: 1366,
                landscape: false,
                layoutWidth: 1024,
                finePointer: false,
            }),
        ).toBe(false);
        // A desktop zoomed out to 50% lays out wider than its screen, but has a mouse.
        expect(
            inDesktopMode({
                screenWidth: 1920,
                screenHeight: 1080,
                landscape: true,
                layoutWidth: 3840,
                finePointer: true,
            }),
        ).toBe(false);
        expect(inDesktopMode({ ...phone, layoutWidth: 0 })).toBe(false);
    });

    it('says where the switch is', () => {
        expect(desktopModeSteps('Mozilla/5.0 (X11; Linux x86_64) Chrome/131.0 Safari/537.36', 5)).toMatch(
            /Desktop site/,
        );
        expect(
            desktopModeSteps('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Version/18.0 Safari/605.1.15', 5),
        ).toMatch(/Request Mobile Website/);
        expect(desktopModeSteps('Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0', 5)).toMatch(
            /turn off "Desktop site"/,
        );
    });
});

describe('the hint', () => {
    afterEach(() => {
        document.querySelectorAll('.desktop-hint').forEach((n) => n.remove());
        localStorage.clear();
    });
    const fakeWindow = (layoutWidth) => ({
        document,
        localStorage,
        innerWidth: layoutWidth,
        screen: { width: 412, height: 915 },
        navigator: { userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Chrome/131.0', maxTouchPoints: 5 },
        matchMedia: () => ({ matches: false }),
    });

    it('shows once, scaled up, and stays dismissed', () => {
        const banner = showDesktopModeHint(fakeWindow(980));
        expect(banner.textContent).toMatch(/Desktop mode is on.*untick "Desktop site"/);
        expect(banner.style.getPropertyValue('--hint-scale')).toBe('2.379');
        banner.querySelector('button').click();
        expect(document.querySelector('.desktop-hint')).toBeNull();
        expect(showDesktopModeHint(fakeWindow(980))).toBeNull();
    });

    it('stays away on a phone showing the phone layout', () => {
        expect(showDesktopModeHint(fakeWindow(412))).toBeNull();
    });
});
