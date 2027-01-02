// Status bar and window background bridge for the light theme (D32 C1).
//
// The shared UI is the source of truth for the effective theme: it posts
// `{ dark }` synchronously to `window.webkit.messageHandlers.keelSystemBars`
// (C0: no new Tauri command or event). This bridge installs that message
// handler on the main window's WKWebView and never changes
// `overrideUserInterfaceStyle`, because that would also flip WKWebView's
// `prefers-color-scheme` and could fight the UI's own theme listener; it only
// overrides the root view controller's status bar style and paints the
// window/WebView background.
//
// Every color is resolved to a concrete sRGB value before assignment, so the
// scanner's background snapshot/restore reads and restores the exact current
// color instead of a trait-dependent dynamic object.
//
// The handler install is idempotent and re-run from Rust lifecycle hooks
// (setup, page load, window focus and foreground activation). While no main
// WebView exists it retries fast for a short burst and then at a slower
// cadence instead of giving up, so a scene that attaches late still starts
// receiving later style posts.

#import "ThemeBridge.h"

#import <UIKit/UIKit.h>
#import <WebKit/WebKit.h>
#import <objc/runtime.h>
#import <stdbool.h>
#import <stdint.h>
#import <stdio.h>

#ifdef __cplusplus
extern "C" {
#endif
bool keel_ios_theme_preview_active(void);
#ifdef __cplusplus
}
#endif

static NSString *const kKeelThemeHandlerName = @"keelSystemBars";

static BOOL gKeelDarkSurface = NO;
static id gKeelMessageHandler = nil;
static BOOL gKeelInstallRetryScheduled = NO;
static int gKeelInstallAttempts = 0;
static uint64_t gKeelInstallRetryToken = 0;
static const int kKeelInstallFastRetryAttempts = 200;
static const int64_t kKeelInstallFastRetryDelayMs = 50;
static const int64_t kKeelInstallSlowRetryDelayMs = 500;

@class KeelThemeMessageHandler;

static UIColor *KeelThemeBackgroundColor(BOOL dark) {
    if (dark) {
        return [UIColor colorWithRed:(11.0 / 255.0)
                               green:(18.0 / 255.0)
                                blue:(32.0 / 255.0)
                               alpha:1.0];
    }
    return [UIColor colorWithRed:(255.0 / 255.0)
                           green:(255.0 / 255.0)
                            blue:(255.0 / 255.0)
                           alpha:1.0];
}

static UIWindow *KeelMainWindow(void) {
    UIApplication *application = [UIApplication sharedApplication];
    for (UIScene *scene in application.connectedScenes) {
        if (![scene isKindOfClass:[UIWindowScene class]]) {
            continue;
        }
        UIWindowScene *windowScene = (UIWindowScene *)scene;
        UIWindow *keyWindow = windowScene.keyWindow;
        if (keyWindow != nil) {
            return keyWindow;
        }
    }
    for (UIScene *scene in application.connectedScenes) {
        if (![scene isKindOfClass:[UIWindowScene class]]) {
            continue;
        }
        UIWindowScene *windowScene = (UIWindowScene *)scene;
        for (UIWindow *window in windowScene.windows) {
            return window;
        }
    }
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
    return application.windows.firstObject;
#pragma clang diagnostic pop
}

static UIStatusBarStyle KeelPreferredStatusBarStyle(id self, SEL _cmd) {
    (void)self;
    (void)_cmd;
    return gKeelDarkSurface ? UIStatusBarStyleLightContent
                            : UIStatusBarStyleDarkContent;
}

static BOOL KeelInstallStatusBarStyle(UIViewController *root) {
    if (root == nil) {
        return NO;
    }
    Class cls = object_getClass(root);
    SEL selector = @selector(preferredStatusBarStyle);
    Method existing = class_getInstanceMethod(cls, selector);
    if (existing != NULL &&
        method_getImplementation(existing) == (IMP)KeelPreferredStatusBarStyle) {
        return YES;
    }
    static char types[32];
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        snprintf(types, sizeof(types), "%s@:", @encode(UIStatusBarStyle));
    });
    BOOL installed = class_addMethod(cls, selector, (IMP)KeelPreferredStatusBarStyle, types);
    if (!installed) {
        // A root controller class that already defines the selector (now or
        // in a future tao/UIKit version) makes class_addMethod fail; override
        // that implementation in place rather than silently doing nothing.
        Method own = class_getInstanceMethod(cls, selector);
        if (own != NULL) {
            method_setImplementation(own, (IMP)KeelPreferredStatusBarStyle);
            installed = YES;
        }
    }
    if (!installed) {
        fprintf(stderr, "keel-ios: status bar style override unavailable\n");
        return NO;
    }
    return class_getMethodImplementation(cls, selector) == (IMP)KeelPreferredStatusBarStyle;
}

static void KeelApplyStatusBarOnMain(BOOL dark) {
    gKeelDarkSurface = dark;
    UIWindow *window = KeelMainWindow();
    UIViewController *root = window.rootViewController;
    if (root == nil) {
        return;
    }
    if (KeelInstallStatusBarStyle(root)) {
        [root setNeedsStatusBarAppearanceUpdate];
    }
}

static void KeelCollectWebViews(UIView *view, NSMutableArray<WKWebView *> *webViews) {
    if ([view isKindOfClass:[WKWebView class]]) {
        [webViews addObject:(WKWebView *)view];
    }
    for (UIView *subview in view.subviews) {
        KeelCollectWebViews(subview, webViews);
    }
}

static void KeelApplyBackgroundOnMain(BOOL dark) {
    // The scanner preview owns the transparent window surfaces for the whole
    // attach, including the in-flight build/clear window before its session is
    // registered. Never paint an opaque background over it, whatever path
    // reaches here.
    if (keel_ios_theme_preview_active()) {
        return;
    }
    UIWindow *window = KeelMainWindow();
    if (window == nil) {
        return;
    }
    UIColor *color = KeelThemeBackgroundColor(dark);
    window.backgroundColor = color;
    UIView *rootView = window.rootViewController.view;
    if (rootView != nil) {
        rootView.backgroundColor = color;
    }
    NSMutableArray<WKWebView *> *webViews = [NSMutableArray array];
    if (rootView != nil) {
        KeelCollectWebViews(rootView, webViews);
    }
    for (WKWebView *webView in webViews) {
        // Paint the WebView, every ancestor up to the window (Tauri's root
        // view and any wrapper) and the inner scroll/overscroll surfaces; the
        // scanner's snapshot/restore walks the same surfaces.
        UIView *cursor = webView;
        while (cursor != nil) {
            cursor.backgroundColor = color;
            if (cursor == window) {
                break;
            }
            cursor = cursor.superview;
        }
        webView.backgroundColor = color;
        webView.scrollView.backgroundColor = color;
        if ([webView respondsToSelector:@selector(setUnderPageBackgroundColor:)]) {
            webView.underPageBackgroundColor = color;
        }
    }
}

static void KeelApplyOnMain(BOOL dark, BOOL updateBackground) {
    KeelApplyStatusBarOnMain(dark);
    if (updateBackground) {
        KeelApplyBackgroundOnMain(dark);
    }
}

static void KeelHandleThemeMessage(BOOL dark) {
    if (![NSThread isMainThread]) {
        dispatch_async(dispatch_get_main_queue(), ^{
            KeelHandleThemeMessage(dark);
        });
        return;
    }
    // The scanner preview clears the window/WebView backgrounds to show the
    // camera; during a scan only the status bar icon style may change.
    // The scanner restores its background snapshot on detach, and the UI
    // posts the restored style after scanStop; never paint over the preview.
    if (keel_ios_theme_preview_active()) {
        KeelApplyOnMain(dark, NO);
    } else {
        KeelApplyOnMain(dark, YES);
    }
}

@interface KeelThemeMessageHandler : NSObject <WKScriptMessageHandler>
@end

@implementation KeelThemeMessageHandler

- (void)userContentController:(WKUserContentController *)userContentController
      didReceiveScriptMessage:(WKScriptMessage *)message {
    (void)userContentController;
    if (![message.name isEqualToString:kKeelThemeHandlerName]) {
        return;
    }
    id body = message.body;
    if (![body isKindOfClass:[NSDictionary class]]) {
        return;
    }
    id darkValue = [(NSDictionary *)body objectForKey:@"dark"];
    if (![darkValue isKindOfClass:[NSNumber class]]) {
        return;
    }
    KeelHandleThemeMessage([(NSNumber *)darkValue boolValue]);
}

@end

static BOOL KeelEnsureThemeHandlerInstalled(void) {
    UIWindow *window = KeelMainWindow();
    if (window == nil) {
        return NO;
    }
    UIView *rootView = window.rootViewController.view;
    if (rootView == nil) {
        return NO;
    }
    NSMutableArray<WKWebView *> *webViews = [NSMutableArray array];
    KeelCollectWebViews(rootView, webViews);
    if (webViews.count == 0) {
        return NO;
    }
    if (gKeelMessageHandler == nil) {
        gKeelMessageHandler = [[KeelThemeMessageHandler alloc] init];
    }
    static const void *kInstalledKey = &kInstalledKey;
    BOOL complete = YES;
    for (WKWebView *webView in webViews) {
        WKUserContentController *controller = webView.configuration.userContentController;
        if (controller == nil) {
            complete = NO;
            continue;
        }
        if (objc_getAssociatedObject(controller, kInstalledKey) != nil) {
            continue;
        }
        [controller addScriptMessageHandler:gKeelMessageHandler name:kKeelThemeHandlerName];
        objc_setAssociatedObject(controller, kInstalledKey, @YES, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
        if (objc_getAssociatedObject(controller, kInstalledKey) == nil) {
            complete = NO;
        }
    }
    return complete;
}

static void KeelScheduleThemeInstallRetryOnMain(void) {
    if (gKeelInstallRetryScheduled) {
        return;
    }
    gKeelInstallRetryScheduled = YES;
    const uint64_t token = ++gKeelInstallRetryToken;
    const int64_t delayMs = gKeelInstallAttempts < kKeelInstallFastRetryAttempts
                                ? kKeelInstallFastRetryDelayMs
                                : kKeelInstallSlowRetryDelayMs;
    gKeelInstallAttempts += 1;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, delayMs * NSEC_PER_MSEC),
                   dispatch_get_main_queue(), ^{
                       if (token != gKeelInstallRetryToken) {
                           return;
                       }
                       gKeelInstallRetryScheduled = NO;
                       if (KeelEnsureThemeHandlerInstalled()) {
                           return;
                       }
                       KeelScheduleThemeInstallRetryOnMain();
                   });
}

void keel_theme_install_bridge(void) {
    if (![NSThread isMainThread]) {
        dispatch_async(dispatch_get_main_queue(), ^{
            keel_theme_install_bridge();
        });
        return;
    }
    // Each lifecycle call starts a fresh fast burst and invalidates any
    // pending slow retry. Installing on an already-marked content controller
    // is a no-op, so repeated calls are idempotent.
    gKeelInstallAttempts = 0;
    gKeelInstallRetryToken += 1;
    gKeelInstallRetryScheduled = NO;
    if (KeelEnsureThemeHandlerInstalled()) {
        return;
    }
    KeelScheduleThemeInstallRetryOnMain();
}

// KVC helpers for the scanner preview's transparent WebView base. The
// `drawsBackground` key is not public API: an unknown key raises
// NSUnknownKeyException, so every access is wrapped in @try/@catch and reports
// failure instead of crashing. `view` is a borrowed WKWebView pointer; `out`
// is written only when the read succeeds.
#ifdef __cplusplus
extern "C" {
#endif

bool keel_ios_webview_draws_background_get(void *view, bool *out) {
    if (view == NULL || out == NULL) {
        return false;
    }
    @try {
        id object = (__bridge id)view;
        id value = [object valueForKey:@"drawsBackground"];
        if (![value isKindOfClass:[NSNumber class]]) {
            return false;
        }
        *out = [(NSNumber *)value boolValue] ? true : false;
        return true;
    } @catch (NSException *exception) {
        (void)exception;
        return false;
    }
}

bool keel_ios_webview_draws_background_set(void *view, bool value) {
    if (view == NULL) {
        return false;
    }
    @try {
        id object = (__bridge id)view;
        [object setValue:[NSNumber numberWithBool:(value ? YES : NO)]
                  forKey:@"drawsBackground"];
        return true;
    } @catch (NSException *exception) {
        (void)exception;
        return false;
    }
}

#ifdef __cplusplus
}
#endif
