package com.ntr.miniclick;

import android.app.Instrumentation;
import android.app.UiAutomation;
import android.os.Bundle;
import android.graphics.Rect;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityWindowInfo;

import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.List;

/**
 * Clicks a node the NTR terminal's mini LCD panel owns.
 *
 * The mini panel is a view subtree inside the main window (activity_main_mini_screen,
 * laid out at [0,0][480,320]) that the vendor mirrors onto the second physical
 * screen. The unit has one Android display and one digitizer sized to the main
 * panel, so `adb shell input tap` at a mini element's coordinates is swallowed by
 * whatever main-screen view sits on top — verified: the view tree comes back
 * unchanged. AccessibilityNodeInfo.ACTION_CLICK invokes the view's click listener
 * directly instead of synthesising a touch, which sidesteps hit-testing entirely.
 *
 * Also dumps the hierarchy of EVERY window, which `uiautomator dump` cannot do — it
 * returns the top window only, so any dialog on the main screen hides the mini
 * subtree underneath it and the panel appears to have gone blank.
 *
 * Usage (from adb):
 *   am instrument -w -e id <full:id/name> com.ntr.miniclick/.Clicker
 *   am instrument -w -e text "Settings"  com.ntr.miniclick/.Clicker
 *   am instrument -w -e at 400,289       com.ntr.miniclick/.Clicker
 *   am instrument -w -e dump 1           com.ntr.miniclick/.Clicker
 *
 * `at x,y` clicks the innermost clickable node whose bounds hold that point — for
 * mini-panel buttons that carry neither an id nor a label (icon-only ImageButtons
 * such as the cash-back keypad's enter key).
 *
 * A click prints one line: OK | FAILED | NOT_FOUND | NOT_CLICKABLE | ERROR, followed
 * by the selector, so the caller can tell "the button refused the click" from "no
 * such node". A dump prints one line of uiautomator-shaped XML. Exit is always 0.
 */
public class Clicker extends Instrumentation {

    /** How long to keep looking for the node before giving up. */
    private static final long FIND_TIMEOUT_MS = 10_000L;
    private static final long POLL_MS = 300L;
    /** The mini panel's subtree inside the main window. */
    private static final String MINI_ROOT_ID = "com.appcard.androidterminal:id/activity_main_mini_screen";
    /** How long a dump waits for Android to hand over the window list. */
    private static final long WINDOWS_TIMEOUT_MS = 3_000L;

    private Bundle args = new Bundle();

    @Override
    public void onCreate(Bundle arguments) {
        if (arguments != null) args = arguments;
        start();
    }

    @Override
    public void onStart() {
        String result;
        try {
            result = args.getString("dump") != null ? dump() : click();
        } catch (Throwable t) {
            // Any failure is reported, never thrown: the caller parses one line.
            result = "ERROR " + t;
        }
        Bundle out = new Bundle();
        out.putString("stream", result + "\n");
        finish(0, out);
    }

    private String click() throws Exception {
        // FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES matters here: the plain
        // getUiAutomation() takes over the accessibility subsystem and disables every
        // installed service while it holds the connection. The terminal's own remote
        // support (io.cobrowse.CobrowseAccessibilityService, the "Use Terminal"
        // toggle) is one of those, and Go Remote silently falls back to Android's
        // accessibility settings page once it has been switched off.
        final UiAutomation automation =
                getUiAutomation(UiAutomation.FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES);
        final String id = args.getString("id");
        final String text = args.getString("text");
        final String at = args.getString("at");
        if (at != null) return clickAt(automation, at);
        if (id == null && text == null) return "ERROR no -e id, -e text or -e at given";
        final String selector = id != null ? "id=" + id : "text=" + text;

        final long deadline = System.currentTimeMillis() + FIND_TIMEOUT_MS;
        while (System.currentTimeMillis() < deadline) {
            AccessibilityNodeInfo root = automation.getRootInActiveWindow();
            if (root != null) {
                AccessibilityNodeInfo found = find(root, id, text);
                if (found != null) {
                    // The labelled node is often a non-clickable TextView inside a
                    // clickable row, so walk up to the nearest clickable ancestor —
                    // the same rule the engine's finder uses.
                    AccessibilityNodeInfo target = nearestClickable(found);
                    if (target == null) return "NOT_CLICKABLE " + selector;
                    boolean ok = target.performAction(AccessibilityNodeInfo.ACTION_CLICK);
                    return (ok ? "OK " : "FAILED ") + selector;
                }
            }
            Thread.sleep(POLL_MS);
        }
        return "NOT_FOUND " + selector;
    }

    /** Click the innermost clickable node under a screen point ("x,y"). */
    private String clickAt(UiAutomation automation, String at) throws Exception {
        final String selector = "at=" + at;
        final String[] xy = at.split(",");
        if (xy.length != 2) return "ERROR bad -e at (want x,y) " + selector;
        final int x = Integer.parseInt(xy[0].trim()), y = Integer.parseInt(xy[1].trim());
        final long deadline = System.currentTimeMillis() + FIND_TIMEOUT_MS;
        while (System.currentTimeMillis() < deadline) {
            AccessibilityNodeInfo root = automation.getRootInActiveWindow();
            // Only the mini panel: it shares coordinates with the main screen's top
            // strip, and a point there must never land on a main-screen view.
            List<AccessibilityNodeInfo> mini = root == null ? null
                    : root.findAccessibilityNodeInfosByViewId(MINI_ROOT_ID);
            if (mini != null && !mini.isEmpty()) {
                AccessibilityNodeInfo target = deepestClickableAt(mini.get(0), x, y);
                if (target != null) {
                    boolean ok = target.performAction(AccessibilityNodeInfo.ACTION_CLICK);
                    return (ok ? "OK " : "FAILED ") + selector;
                }
            }
            Thread.sleep(POLL_MS);
        }
        return "NOT_FOUND " + selector;
    }

    /**
     * Depth-first, later siblings first (they draw on top). Returns the deepest
     * clickable node containing the point, so a button wins over the row around it.
     */
    private AccessibilityNodeInfo deepestClickableAt(AccessibilityNodeInfo n, int x, int y) {
        if (n == null) return null;
        Rect b = new Rect();
        n.getBoundsInScreen(b);
        if (!b.contains(x, y)) return null;
        for (int i = n.getChildCount() - 1; i >= 0; i--) {
            AccessibilityNodeInfo hit = deepestClickableAt(n.getChild(i), x, y);
            if (hit != null) return hit;
        }
        return n.isClickable() && n.isVisibleToUser() ? n : null;
    }

    private AccessibilityNodeInfo find(AccessibilityNodeInfo root, String id, String text) {
        List<AccessibilityNodeInfo> hits = id != null
                ? root.findAccessibilityNodeInfosByViewId(id)
                : root.findAccessibilityNodeInfosByText(text);
        if (hits == null || hits.isEmpty()) return null;
        // Prefer a hit that is itself clickable, else the first.
        for (AccessibilityNodeInfo n : hits) if (n != null && n.isClickable()) return n;
        return hits.get(0);
    }

    private AccessibilityNodeInfo nearestClickable(AccessibilityNodeInfo node) {
        for (AccessibilityNodeInfo n = node; n != null; n = n.getParent()) {
            if (n.isClickable()) return n;
        }
        return null;
    }

    /**
     * Every window's tree as one line of uiautomator-shaped XML, bottom window first.
     *
     * `uiautomator dump` serialises getRootInActiveWindow() and nothing else. The mini
     * panel lives in the activity's window, so while a dialog is up that dump has no
     * mini subtree at all and the server cannot tell "panel is blank" from "panel is
     * hidden behind a dialog". UiAutomation.getWindows() sees them all.
     *
     * The attribute names match uiautomator's so the existing parser reads both.
     */
    private String dump() throws Exception {
        final UiAutomation automation =
                getUiAutomation(UiAutomation.FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES);
        // The window list is filled in a moment after the connection is made, so a
        // read taken at once can find it empty (and no active root either) on a
        // terminal that is showing a perfectly good screen. Wait for it to arrive.
        List<AccessibilityWindowInfo> windows = new ArrayList<>();
        final long deadline = System.currentTimeMillis() + WINDOWS_TIMEOUT_MS;
        while (true) {
            windows = new ArrayList<>(automation.getWindows());
            if (hasRoot(windows) || System.currentTimeMillis() >= deadline) break;
            Thread.sleep(150L);
        }
        if (!hasRoot(windows)) {
            // Still nothing: the top window alone beats no answer at all.
            AccessibilityNodeInfo root = automation.getRootInActiveWindow();
            if (root == null) return "ERROR no windows";
            StringBuilder only = new StringBuilder("<hierarchy rotation=\"0\">");
            writeNode(only, root, 0);
            return only.append("</hierarchy>").toString();
        }
        // Draw order: the activity sits under the dialogs that cover it, and the
        // parser's "later sibling wins" rule expects that same order.
        Collections.sort(windows, new Comparator<AccessibilityWindowInfo>() {
            @Override public int compare(AccessibilityWindowInfo a, AccessibilityWindowInfo b) {
                return Integer.compare(a.getLayer(), b.getLayer());
            }
        });
        StringBuilder xml = new StringBuilder("<hierarchy rotation=\"0\">");
        for (AccessibilityWindowInfo w : windows) {
            AccessibilityNodeInfo root = w.getRoot();
            if (root != null) writeNode(xml, root, 0);
        }
        return xml.append("</hierarchy>").toString();
    }

    /** True once at least one window can actually be read. */
    private boolean hasRoot(List<AccessibilityWindowInfo> windows) {
        for (AccessibilityWindowInfo w : windows) if (w.getRoot() != null) return true;
        return false;
    }

    private void writeNode(StringBuilder xml, AccessibilityNodeInfo n, int index) {
        Rect b = new Rect();
        n.getBoundsInScreen(b);
        xml.append("<node index=\"").append(index).append("\"")
           .append(" text=\"").append(esc(n.getText())).append("\"")
           .append(" resource-id=\"").append(esc(n.getViewIdResourceName())).append("\"")
           .append(" class=\"").append(esc(n.getClassName())).append("\"")
           .append(" package=\"").append(esc(n.getPackageName())).append("\"")
           .append(" content-desc=\"").append(esc(n.getContentDescription())).append("\"")
           .append(" checkable=\"").append(n.isCheckable()).append("\"")
           .append(" checked=\"").append(n.isChecked()).append("\"")
           .append(" clickable=\"").append(n.isClickable()).append("\"")
           .append(" enabled=\"").append(n.isEnabled()).append("\"")
           .append(" focusable=\"").append(n.isFocusable()).append("\"")
           .append(" focused=\"").append(n.isFocused()).append("\"")
           .append(" scrollable=\"").append(n.isScrollable()).append("\"")
           .append(" long-clickable=\"").append(n.isLongClickable()).append("\"")
           .append(" password=\"").append(n.isPassword()).append("\"")
           .append(" selected=\"").append(n.isSelected()).append("\"")
           .append(" bounds=\"[").append(b.left).append(",").append(b.top).append("][")
           .append(b.right).append(",").append(b.bottom).append("]\"");
        int kids = n.getChildCount();
        if (kids == 0) { xml.append(" />"); return; }
        xml.append(">");
        for (int i = 0; i < kids; i++) {
            AccessibilityNodeInfo child = n.getChild(i);
            if (child != null) writeNode(xml, child, i);
        }
        xml.append("</node>");
    }

    /** XML-escape, and flatten newlines: the whole dump has to stay on one line. */
    private String esc(CharSequence cs) {
        if (cs == null) return "";
        StringBuilder out = new StringBuilder(cs.length());
        for (int i = 0; i < cs.length(); i++) {
            char c = cs.charAt(i);
            if (c == '&') out.append("&amp;");
            else if (c == '<') out.append("&lt;");
            else if (c == '>') out.append("&gt;");
            else if (c == '"') out.append("&quot;");
            else if (c == 10 || c == 13) out.append("&#10;");
            else out.append(c);
        }
        return out.toString();
    }
}
