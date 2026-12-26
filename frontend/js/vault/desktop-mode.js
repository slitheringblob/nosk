/**
 * Phones in the browser's "Desktop site" mode ignore the viewport tag on purpose and lay every
 * page out at least 980px wide, so nosk shows its desktop layout, shrunk to fit. A page can't turn
 * that mode off (and forcing a phone layout under it breaks menus and drawings), so say how.
 */

const DISMISSED_KEY = 'nosk.desktopModeHint';

/** A touch screen laying the page out much wider than the screen itself: desktop mode. */
export function inDesktopMode({ layoutWidth, screenWidth, screenHeight, landscape, finePointer }) {
    if (finePointer || !layoutWidth || !screenWidth) return false;
    const short = Math.min(screenWidth, screenHeight || screenWidth);
    const long = Math.max(screenWidth, screenHeight || screenWidth);
    // iPhones report the portrait size even when turned; Android swaps. Use the side across.
    const across = landscape ? long : short;
    return across < 900 && layoutWidth > across * 1.2;
}

/** Where the switch is. In desktop mode the browser pretends to be a desktop one, so guess loosely. */
export function desktopModeSteps(userAgent = '', maxTouchPoints = 0) {
    if (/Firefox\//.test(userAgent)) return 'open the ⋮ menu and turn off "Desktop site"';
    if (/Macintosh/.test(userAgent) && maxTouchPoints > 0) {
        return 'tap "aA" in the address bar, then "Request Mobile Website"';
    }
    return 'open the browser menu (⋮) and untick "Desktop site"';
}

export function showDesktopModeHint(win = window) {
    try {
        if (win.localStorage.getItem(DISMISSED_KEY)) return null;
    } catch {
        // Private windows: show it, just don't remember the dismissal.
    }
    const doc = win.document;
    const matches = (query) => win.matchMedia?.(query).matches ?? false;
    const layoutWidth = doc.documentElement.clientWidth || win.innerWidth;
    const screenWidth = win.screen?.width;
    const screenHeight = win.screen?.height;
    const landscape = matches('(orientation: landscape)');
    const finePointer = matches('(hover: hover) and (pointer: fine)');
    if (!inDesktopMode({ layoutWidth, screenWidth, screenHeight, landscape, finePointer })) return null;

    const across = landscape ? Math.max(screenWidth, screenHeight) : Math.min(screenWidth, screenHeight);
    const banner = doc.createElement('div');
    banner.className = 'desktop-hint';
    banner.setAttribute('role', 'status');
    // The page is shown shrunk by about across/layoutWidth; scale the banner back up to be readable.
    banner.style.setProperty('--hint-scale', (layoutWidth / across).toFixed(3));
    const text = doc.createElement('p');
    const lead = doc.createElement('b');
    lead.textContent = 'Desktop mode is on. ';
    text.append(
        lead,
        `Your browser is showing nosk's desktop layout. For the phone layout, ${desktopModeSteps(
            win.navigator?.userAgent,
            win.navigator?.maxTouchPoints,
        )}.`,
    );
    const close = doc.createElement('button');
    close.type = 'button';
    close.textContent = '×';
    close.setAttribute('aria-label', 'Dismiss');
    close.addEventListener('click', () => {
        try {
            win.localStorage.setItem(DISMISSED_KEY, '1');
        } catch {
            // Not remembered in private windows.
        }
        banner.remove();
    });
    banner.append(text, close);
    doc.body.append(banner);
    return banner;
}
