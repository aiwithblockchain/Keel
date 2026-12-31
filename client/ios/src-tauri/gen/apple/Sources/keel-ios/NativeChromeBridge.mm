// Native iOS navigation and tab bars with the system Liquid Glass appearance.
//
// The shared web UI posts its derived chrome state through the WKWebView
// script message handler `keelNativeChrome` (no new Tauri command or event).
// The bridge mirrors that state onto a real UINavigationBar/UITabBar placed
// over the WebView, relays native taps back through
// `window.__keelNativeChromeAction`, and reports the measured bar insets to
// the page as CSS variables. The web chrome is hidden only through classes
// the bridge toggles after it has applied a state, so a missing bridge leaves
// the plain web bars in place.
//
// All bar views get their own overrideUserInterfaceStyle; the root window
// and WebView are never overridden, so `prefers-color-scheme` in the page
// keeps following the shared theme.

#import "NativeChromeBridge.h"
#import "AppBadgeDisplayReset.h"

#import <CoreFoundation/CoreFoundation.h>
#import <UIKit/UIKit.h>
#import <UserNotifications/UserNotifications.h>
#import <WebKit/WebKit.h>
#import <math.h>
#import <objc/runtime.h>
#import <stdbool.h>
#import <stdint.h>

static NSString *const kKeelChromeHandlerName = @"keelNativeChrome";
static NSString *const kKeelAppBadgeHandlerName = @"keelAppBadge";
static NSString *const kKeelPasteHandlerName = @"keelPasteMenu";
static NSString *const kKeelPasteDismissHandlerName = @"keelPasteDismiss";
static char kKeelActionIDKey;

static const int kKeelChromeFastRetryAttempts = 200;
static const int64_t kKeelChromeFastRetryDelayMs = 50;
static const int64_t kKeelChromeSlowRetryDelayMs = 500;

@class KeelChromeController;
@class KeelChromeOverlayView;
@class KeelNavTitleView;

static KeelChromeController *gKeelChromeController = nil;
static KeelChromeOverlayView *gKeelChromeOverlay = nil;
static UINavigationBar *gKeelNavBar = nil;
static UIView *gKeelNavBackdrop = nil;
static UIView *gKeelNavBackdropLine = nil;
static BOOL gKeelNavScrolled = NO;
static UINavigationItem *gKeelNavItem = nil;
static KeelNavTitleView *gKeelNavTitleView = nil;
static NSString *gKeelNavAvatarData = @"";
static UITabBar *gKeelTabBar = nil;
static UITabBarItem *gKeelChatsItem = nil;
static UITabBarItem *gKeelSettingsItem = nil;
static __weak WKWebView *gKeelChromeWebView = nil;
static BOOL gKeelNavVisible = NO;
static BOOL gKeelTabsVisible = NO;
static BOOL gKeelKeyboardVisible = NO;
static BOOL gKeelChromeDark = NO;
static UIButton *gKeelSheetCloseButton = nil;
static UIButton *gKeelSheetCloseHitButton = nil;
static CGRect gKeelSheetCloseRect = {0};
static BOOL gKeelSheetCloseVisible = NO;
static NSString *gKeelSheetCloseLabel = @"";
static NSString *gKeelLastChromeJS = @"";
static CGFloat gKeelWebSafeTop = 0.0;
static CGFloat gKeelWebSafeBottom = 0.0;
static CGFloat gKeelAppliedSafeTop = 0.0;
static BOOL gKeelChromeRetryScheduled = NO;
static uint64_t gKeelChromeRetryToken = 0;
static int gKeelChromeAttachAttempts = 0;

static void KeelReportChrome(BOOL force);
static void KeelLayoutChrome(void);
static void KeelInstallAttemptOnMain(void);
static void KeelScheduleChromeRetryOnMain(void);

static UIWindow *KeelChromeMainWindow(void) {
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

static void KeelCollectWebViews(UIView *view, NSMutableArray<WKWebView *> *webViews) {
    if ([view isKindOfClass:[WKWebView class]]) {
        [webViews addObject:(WKWebView *)view];
    }
    for (UIView *subview in view.subviews) {
        KeelCollectWebViews(subview, webViews);
    }
}

static WKWebView *KeelChromeWebView(void) {
    if (gKeelChromeWebView != nil) {
        return gKeelChromeWebView;
    }
    UIWindow *window = KeelChromeMainWindow();
    if (window == nil) {
        return nil;
    }
    UIView *root = window.rootViewController.view ?: window;
    NSMutableArray<WKWebView *> *webViews = [NSMutableArray array];
    KeelCollectWebViews(root, webViews);
    WKWebView *first = webViews.firstObject;
    gKeelChromeWebView = first;
    return first;
}

static UIImage *KeelFirstSymbol(NSArray<NSString *> *names) {
    if (@available(iOS 13.0, *)) {
        for (NSString *name in names) {
            UIImage *image = [UIImage systemImageNamed:name];
            if (image != nil) {
                return image;
            }
        }
    }
    return nil;
}

static UIImage *KeelActionImage(NSString *action) {
    if ([action isEqualToString:@"back"]) {
        return KeelFirstSymbol(@[ @"chevron.backward", @"chevron.left" ]);
    }
    if ([action isEqualToString:@"share"]) {
        return KeelFirstSymbol(@[ @"square.and.arrow.up" ]);
    }
    if ([action isEqualToString:@"lock"]) {
        return KeelFirstSymbol(@[ @"lock" ]);
    }
    if ([action isEqualToString:@"newChat"]) {
        return KeelFirstSymbol(@[ @"plus.bubble.fill", @"plus.bubble", @"square.and.pencil" ]);
    }
    if ([action isEqualToString:@"menu"]) {
        return KeelFirstSymbol(@[ @"ellipsis", @"ellipsis.circle" ]);
    }
    return nil;
}

static UIImage *KeelTabImage(NSString *tab, BOOL selected) {
    if ([tab isEqualToString:@"chats"]) {
        return KeelFirstSymbol(selected ? @[ @"bubble.left.fill", @"bubble.left" ]
                                        : @[ @"bubble.left", @"bubble.left.fill" ]);
    }
    return KeelFirstSymbol(selected ? @[ @"gearshape.fill", @"gearshape" ]
                                    : @[ @"gearshape", @"gearshape.fill" ]);
}

static BOOL KeelIsKnownAction(NSString *action) {
    return [action isEqualToString:@"back"] ||
           [action isEqualToString:@"share"] ||
           [action isEqualToString:@"lock"] ||
           [action isEqualToString:@"newChat"] ||
           [action isEqualToString:@"menu"];
}

static NSString *KeelTrimmedString(id value, NSUInteger maxLength) {
    if (![value isKindOfClass:[NSString class]]) {
        return @"";
    }
    NSString *text = [(NSString *)value
        stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
    if (text.length > maxLength) {
        text = [text substringToIndex:maxLength];
    }
    return text;
}

static UIImage *KeelAvatarImageFromDataURL(NSString *dataURL) {
    if (dataURL.length == 0) {
        return nil;
    }
    NSRange comma = [dataURL rangeOfString:@","];
    if (comma.location == NSNotFound || comma.location + 1 >= dataURL.length) {
        return nil;
    }
    NSString *payload = [dataURL substringFromIndex:comma.location + 1];
    NSData *data = [[NSData alloc]
        initWithBase64EncodedString:payload
                            options:NSDataBase64DecodingIgnoreUnknownCharacters];
    if (data.length == 0) {
        return nil;
    }
    return [UIImage imageWithData:data];
}

static NSArray<NSDictionary *> *KeelActionArray(id value) {
    if (![value isKindOfClass:[NSArray class]]) {
        return @[];
    }
    NSMutableArray<NSDictionary *> *result = [NSMutableArray array];
    for (id entry in (NSArray *)value) {
        if (![entry isKindOfClass:[NSDictionary class]]) {
            continue;
        }
        NSDictionary *dict = (NSDictionary *)entry;
        id actionValue = [dict objectForKey:@"id"];
        if (![actionValue isKindOfClass:[NSString class]] ||
            !KeelIsKnownAction((NSString *)actionValue)) {
            continue;
        }
        if (result.count >= 4) {
            break;
        }
        NSString *label = KeelTrimmedString([dict objectForKey:@"label"], 120);
        id disabledValue = [dict objectForKey:@"disabled"];
        BOOL disabled = [disabledValue isKindOfClass:[NSNumber class]] &&
                        [(NSNumber *)disabledValue boolValue];
        [result addObject:@{
            @"id": actionValue,
            @"label": label,
            @"disabled": @(disabled),
        }];
    }
    return result;
}

static UIColor *KeelColorFromHex(NSString *hex) {
    if (![hex isKindOfClass:[NSString class]] || ![hex hasPrefix:@"#"]) {
        return nil;
    }
    NSString *digits = [hex substringFromIndex:1];
    if (digits.length != 6 && digits.length != 8) {
        return nil;
    }
    unsigned int value = 0;
    NSScanner *scanner = [NSScanner scannerWithString:digits];
    if (![scanner scanHexInt:&value]) {
        return nil;
    }
    CGFloat alpha = 1.0;
    if (digits.length == 8) {
        alpha = (value & 0xFF) / 255.0;
        value >>= 8;
    }
    return [UIColor colorWithRed:((value >> 16) & 0xFF) / 255.0
                           green:((value >> 8) & 0xFF) / 255.0
                            blue:(value & 0xFF) / 255.0
                           alpha:alpha];
}

static BOOL KeelParseBadgeRequest(id body, NSInteger *outCount,
                                  uint64_t *outGeneration) {
    if (![body isKindOfClass:[NSDictionary class]]) {
        return NO;
    }
    NSDictionary *dictionary = (NSDictionary *)body;
    id countValue = [dictionary objectForKey:@"count"];
    id generationValue = [dictionary objectForKey:@"generation"];
    if (![countValue isKindOfClass:[NSNumber class]] ||
        ![generationValue isKindOfClass:[NSNumber class]]) {
        return NO;
    }
    if (CFGetTypeID((__bridge CFTypeRef)countValue) == CFBooleanGetTypeID() ||
        CFGetTypeID((__bridge CFTypeRef)generationValue) == CFBooleanGetTypeID()) {
        return NO;
    }
    const double raw = [(NSNumber *)countValue doubleValue];
    // JS Number.MAX_SAFE_INTEGER; 2^53 and above round in double.
    if (!isfinite(raw) || raw < 0.0 || floor(raw) != raw ||
        raw > 9007199254740991.0) {
        return NO;
    }
    const double generationRaw = [(NSNumber *)generationValue doubleValue];
    if (!isfinite(generationRaw) || generationRaw < 1.0 ||
        floor(generationRaw) != generationRaw ||
        generationRaw > 9007199254740991.0) {
        return NO;
    }
    *outCount = (NSInteger)raw;
    *outGeneration = (uint64_t)generationRaw;
    return YES;
}

// Main-thread only. Never acquires the badge ledger lock; the ledger apply
// block calls this directly so calibration and the icon write stay in one
// serialized step.
static BOOL KeelAppBadgeForegroundAllowsCalibration(void) {
    // Calibration may only write the ledger/icon while the app is active.
    // A background late refresh must not flip the ledger back to active.
    return [NSThread isMainThread] &&
           [UIApplication sharedApplication].applicationState == UIApplicationStateActive;
}

static void KeelApplyAppBadgeOnMainNow(NSInteger count) {
    if (![NSThread isMainThread] || count < 0) {
        return;
    }
    if (@available(iOS 16.0, *)) {
        UNUserNotificationCenter *center =
            [UNUserNotificationCenter currentNotificationCenter];
        [center setBadgeCount:count
            withCompletionHandler:^(NSError *error) {
              (void)error;
            }];
        return;
    }
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
    [UIApplication sharedApplication].applicationIconBadgeNumber = count;
#pragma clang diagnostic pop
}

static void KeelSendEvent(NSDictionary *event) {
    if (![NSThread isMainThread]) {
        dispatch_async(dispatch_get_main_queue(), ^{
            KeelSendEvent(event);
        });
        return;
    }
    WKWebView *webView = KeelChromeWebView();
    if (webView == nil) {
        return;
    }
    NSData *data = [NSJSONSerialization dataWithJSONObject:event options:0 error:nil];
    if (data == nil) {
        return;
    }
    NSString *json = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
    if (json == nil) {
        return;
    }
    NSString *js = [NSString
        stringWithFormat:@"window.__keelNativeChromeAction && window.__keelNativeChromeAction(%@);",
                         json];
    [webView evaluateJavaScript:js completionHandler:nil];
}

static void KeelSyncAppBadgeAuthorityOnMain(void) {
    if (![NSThread isMainThread]) {
        dispatch_async(dispatch_get_main_queue(), ^{
            KeelSyncAppBadgeAuthorityOnMain();
        });
        return;
    }
    WKWebView *webView = KeelChromeWebView();
    if (webView == nil) {
        return;
    }
    const uint64_t generation = keel_app_badge_current_generation();
    const uint64_t armed = keel_app_badge_armed_generation();
    const BOOL isArmed = armed != 0 && armed == generation;
    NSDictionary *state = @{
        @"generation": @(generation),
        @"armed": @(isArmed),
    };
    NSData *data = [NSJSONSerialization dataWithJSONObject:state options:0 error:nil];
    if (data == nil) {
        return;
    }
    NSString *json = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
    if (json == nil) {
        return;
    }
    NSString *js = [NSString
        stringWithFormat:
            @"window.__keelAppBadgeAuthority = %@;"
             "if (typeof window.__keelAppBadgeAuthorityChange === 'function') {"
             " window.__keelAppBadgeAuthorityChange(window.__keelAppBadgeAuthority); }",
            json];
    [webView evaluateJavaScript:js completionHandler:nil];
}

void keel_native_app_badge_sync_state(void) {
    if (![NSThread isMainThread]) {
        dispatch_async(dispatch_get_main_queue(), ^{
            KeelSyncAppBadgeAuthorityOnMain();
        });
        return;
    }
    KeelSyncAppBadgeAuthorityOnMain();
}

@interface KeelChromeOverlayView : UIView
@end

@implementation KeelChromeOverlayView

// The overlay spans the whole window so the bars can sit over scrolling
// content; touches outside the bar views must reach the WebView below.
- (UIView *)hitTest:(CGPoint)point withEvent:(UIEvent *)event {
    UIView *hit = [super hitTest:point withEvent:event];
    return hit == self ? nil : hit;
}

- (void)layoutSubviews {
    [super layoutSubviews];
    KeelLayoutChrome();
}

- (void)safeAreaInsetsDidChange {
    [super safeAreaInsetsDidChange];
    [self setNeedsLayout];
}

- (void)didMoveToWindow {
    [super didMoveToWindow];
    [self setNeedsLayout];
}

@end

@interface KeelChromeController : NSObject <WKScriptMessageHandler, UITabBarDelegate>
- (void)createViews;
- (void)applyStateOnMain:(NSDictionary *)state;
@end

// System Paste callout for the New chat address field. The page posts the
// caret box in viewport coordinates to `keelPasteMenu`; the system edit menu
// opens directly below the caret (arrow pointing up) and its Paste action
// runs WebKit's standard `paste:` into the still-focused editable element, so
// the page receives a normal input event. No pasteboard read happens unless
// the system action fails.
//
// The element that opened the current paste menu. Presentation stamps a
// fresh unique token on the active editable field; the paste paths accept
// only that same element while it is still the active eligible field (not
// disabled, read-only or a password field), failing closed on focus transfer.
static uint64_t gKeelPasteTargetToken = 0;
static __weak WKWebView *gKeelPasteTargetWebView = nil;

static NSString *KeelPasteMenuTitle(void) {
    NSString *title = NSLocalizedString(@"KEEL_PASTE_MENU_ACTION", nil);
    if (title.length == 0) {
        title = @"Paste";
    }
    return title;
}

// JSON array so the text/token is a safe JS literal at `%@[0]`.
static NSString *KeelPasteJSONArrayString(NSString *value) {
    NSData *data = [NSJSONSerialization dataWithJSONObject:@[ value ]
                                                   options:0
                                                     error:nil];
    if (data == nil) {
        return nil;
    }
    return [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
}

// Predicate shared by the fallback guard and insert scripts: `e` is the
// element that opened the menu (same token) and still an eligible editable
// field. Anything else refuses the insertion. `:disabled` also covers a field
// inside a disabled fieldset. PasswordInput's reveal toggle renders a plain
// type="text" input; its stable wrapper class marks it as a password field.
static NSString *KeelPasteTargetEligibilityJS(void) {
    return @"if(!e||!Object.prototype.hasOwnProperty.call(e,'__keelPasteTarget')"
            "||e.__keelPasteTarget!==tok)return false;"
            "if(e.tagName!=='INPUT'&&e.tagName!=='TEXTAREA')return false;"
            "if(e.matches(':disabled')||e.readOnly)return false;"
            "if(e.type==='password'||e.closest('.password-input'))return false;";
}

static NSString *KeelPasteTargetBindJS(NSString *tokenJSON) {
    return [NSString stringWithFormat:
        @"(function(){var tok=%@[0];var e=document.activeElement;"
         "if(!e)return false;"
         "if(e.tagName!=='INPUT'&&e.tagName!=='TEXTAREA')return false;"
         "if(e.matches(':disabled')||e.readOnly)return false;"
         "if(e.type==='password'||e.closest('.password-input'))return false;"
         "try{Object.defineProperty(e,'__keelPasteTarget',{value:tok,"
         "writable:true,configurable:true});}catch(_){return false;}"
         "if(e.__keelPasteTarget!==tok)return false;"
         "if(typeof window.__keelPasteDismissCleanup==='function'){"
         "try{window.__keelPasteDismissCleanup();}catch(_){}}"
         "var fired=false;"
         "function cleanup(){"
         "try{e.removeEventListener('focusout',onLeave,true);}catch(_){}"
         "try{document.removeEventListener('focusin',onFocusIn,true);}catch(_){}"
         "try{document.removeEventListener('visibilitychange',onVisibility,true);}catch(_){}"
         "try{window.removeEventListener('pagehide',onLeave,true);}catch(_){}"
         "if(window.__keelPasteDismissCleanup===cleanup){"
         "window.__keelPasteDismissCleanup=null;}}"
         "function leave(){if(fired)return;fired=true;cleanup();"
         "try{var handlers=window.webkit&&window.webkit.messageHandlers;"
         "if(handlers&&handlers.keelPasteDismiss&&"
         "typeof handlers.keelPasteDismiss.postMessage==='function'){"
         "handlers.keelPasteDismiss.postMessage('focus');}}catch(_){}}"
         "function onLeave(){leave();}"
         "function onFocusIn(ev){if(ev&&ev.target!==e){leave();}}"
         "function onVisibility(){if(document.hidden){leave();}}"
         "e.addEventListener('focusout',onLeave,true);"
         "document.addEventListener('focusin',onFocusIn,true);"
         "document.addEventListener('visibilitychange',onVisibility,true);"
         "window.addEventListener('pagehide',onLeave,true);"
         "window.__keelPasteDismissCleanup=cleanup;"
         "return e.__keelPasteTarget===tok;})()",
        tokenJSON];
}

static NSString *KeelPasteTargetGuardJS(NSString *tokenJSON) {
    return [NSString stringWithFormat:
        @"(function(){var tok=%@[0];var e=document.activeElement;"
         "%@return true;})()",
        tokenJSON, KeelPasteTargetEligibilityJS()];
}

static NSString *KeelPasteInsertJS(NSString *tokenJSON, NSString *textJSON) {
    return [NSString stringWithFormat:
        @"(function(){var tok=%@[0];var t=%@[0];var e=document.activeElement;"
         "%@return document.execCommand('insertText',false,t);})()",
        tokenJSON, textJSON, KeelPasteTargetEligibilityJS()];
}

static void KeelSendStandardPaste(void) {
    WKWebView *webView = gKeelPasteTargetWebView;
    if (webView == nil || gKeelPasteTargetToken == 0) {
        return;
    }
    NSString *token = [NSString
        stringWithFormat:@"kpt-%llu", (unsigned long long)gKeelPasteTargetToken];
    NSString *tokenJSON = KeelPasteJSONArrayString(token);
    if (tokenJSON == nil) {
        return;
    }
    __weak WKWebView *weakWebView = webView;
    [webView evaluateJavaScript:KeelPasteTargetGuardJS(tokenJSON)
              completionHandler:^(id result, NSError *error) {
                (void)error;
                if (![result isKindOfClass:[NSNumber class]] ||
                    ![(NSNumber *)result boolValue]) {
                  // Focus moved, the bound field became ineligible or
                  // disappeared: fail closed without reading the pasteboard.
                  return;
                }
                WKWebView *targetWebView = weakWebView;
                if (targetWebView == nil) {
                  return;
                }
                BOOL handled = [[UIApplication sharedApplication]
                    sendAction:NSSelectorFromString(@"paste:")
                            to:nil
                          from:nil
                      forEvent:nil];
                if (handled) {
                  return;
                }
                NSString *text = [UIPasteboard generalPasteboard].string;
                if (text.length == 0) {
                  return;
                }
                NSString *textJSON = KeelPasteJSONArrayString(text);
                if (textJSON == nil) {
                  return;
                }
                NSString *js = KeelPasteInsertJS(tokenJSON, textJSON);
                [targetWebView evaluateJavaScript:js completionHandler:nil];
              }];
}

API_AVAILABLE(ios(16.0))
@interface KeelPasteMenuController : NSObject <UIEditMenuInteractionDelegate>
@property(nonatomic, strong) UIEditMenuInteraction *interaction;
@property(nonatomic, weak) WKWebView *hostView;
@property(nonatomic, assign) CGRect anchorRect;
- (void)attachToWebView:(WKWebView *)webView;
- (void)presentInWebView:(WKWebView *)webView
                    rect:(CGRect)rect
             sourcePoint:(CGPoint)sourcePoint;
@end

@implementation KeelPasteMenuController

- (instancetype)init {
    self = [super init];
    if (self != nil) {
        _interaction = [[UIEditMenuInteraction alloc] initWithDelegate:self];
        _anchorRect = CGRectZero;
    }
    return self;
}

- (void)attachToWebView:(WKWebView *)webView {
    if (webView == nil || self.hostView == webView) {
        return;
    }
    if (self.hostView != nil) {
        [self.hostView removeInteraction:self.interaction];
    }
    [webView addInteraction:self.interaction];
    self.hostView = webView;
}

- (void)presentInWebView:(WKWebView *)webView
                    rect:(CGRect)rect
             sourcePoint:(CGPoint)sourcePoint {
    if (webView == nil) {
        return;
    }
    BOOL alreadyAttached = (self.hostView == webView);
    [self attachToWebView:webView];
    self.anchorRect = rect;
    UIEditMenuConfiguration *configuration =
        [UIEditMenuConfiguration configurationWithIdentifier:nil
                                                  sourcePoint:sourcePoint];
    // Arrow pointing up puts the menu directly below the caret.
    configuration.preferredArrowDirection = UIEditMenuArrowDirectionUp;
    if (!alreadyAttached) {
        // Adding the interaction and presenting in the same turn is dropped;
        // present on the next main-queue turn instead.
        __weak KeelPasteMenuController *weakSelf = self;
        dispatch_async(dispatch_get_main_queue(), ^{
          [weakSelf.interaction presentEditMenuWithConfiguration:configuration];
        });
        return;
    }
    [self.interaction presentEditMenuWithConfiguration:configuration];
}

- (CGRect)editMenuInteraction:(UIEditMenuInteraction *)interaction
    targetRectForConfiguration:(UIEditMenuConfiguration *)configuration {
    (void)interaction;
    (void)configuration;
    return self.anchorRect;
}

- (UIMenu *)editMenuInteraction:(UIEditMenuInteraction *)interaction
         menuForConfiguration:(UIEditMenuConfiguration *)configuration
               suggestedActions:(NSArray<UIMenuElement *> *)suggestedActions {
    (void)interaction;
    (void)configuration;
    (void)suggestedActions;
    UIAction *paste = [UIAction
        actionWithTitle:KeelPasteMenuTitle()
                  image:[UIImage systemImageNamed:@"doc.on.clipboard"]
             identifier:nil
                handler:^(__kindof UIAction * _Nonnull action) {
                  (void)action;
                  dispatch_async(dispatch_get_main_queue(), ^{
                    KeelSendStandardPaste();
                  });
                }];
    return [UIMenu menuWithTitle:@"" children:@[ paste ]];
}

@end

// Weak: the overlay is retained by its superview (the WebView). If the
// WebView goes away without a tap, the overlay leaves with it instead of
// being kept alive by a static strong reference.
static __weak UIView *gKeelLegacyPasteOverlay = nil;

static void KeelDismissLegacyPasteMenu(void) {
    UIView *overlay = gKeelLegacyPasteOverlay;
    [overlay removeFromSuperview];
    gKeelLegacyPasteOverlay = nil;
}

static void KeelPresentLegacyPasteMenu(WKWebView *webView, CGRect rect) {
    if (webView == nil) {
        return;
    }
    KeelDismissLegacyPasteMenu();
    // iOS 15 has no UIEditMenuInteraction. UIMenuController's system `paste:`
    // item would send the action straight to the responder, bypassing the
    // bound-target guard. Present a controlled native button instead: tapping
    // it runs KeelSendStandardPaste(), which validates the bound field again
    // before the responder paste or the pasteboard fallback.
    UIView *overlay = [[UIView alloc] initWithFrame:webView.bounds];
    overlay.backgroundColor = [UIColor clearColor];
    overlay.opaque = NO;
    overlay.accessibilityViewIsModal = YES;
    overlay.autoresizingMask =
        UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
    UIButton *backdrop = [UIButton buttonWithType:UIButtonTypeCustom];
    backdrop.frame = overlay.bounds;
    backdrop.autoresizingMask =
        UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
    backdrop.backgroundColor = [UIColor clearColor];
    backdrop.isAccessibilityElement = NO;
    [backdrop addAction:[UIAction actionWithHandler:^(__kindof UIAction * _Nonnull action) {
      (void)action;
      KeelDismissLegacyPasteMenu();
    }]
     forControlEvents:UIControlEventTouchUpInside];
    [overlay addSubview:backdrop];

    UIButton *pasteButton = [UIButton buttonWithType:UIButtonTypeSystem];
    UIButtonConfiguration *configuration =
        [UIButtonConfiguration grayButtonConfiguration];
    configuration.title = KeelPasteMenuTitle();
    pasteButton.configuration = configuration;
    CGSize fitted = [pasteButton sizeThatFits:CGSizeMake(CGFLOAT_MAX, CGFLOAT_MAX)];
    CGRect bounds = webView.bounds;
    UIEdgeInsets safe = webView.safeAreaInsets;
    CGRect viewport = bounds;
    viewport.origin.x += safe.left;
    viewport.origin.y += safe.top;
    viewport.size.width = MAX(0.0, bounds.size.width - safe.left - safe.right);
    viewport.size.height = MAX(0.0, bounds.size.height - safe.top - safe.bottom);
    if (CGRectGetWidth(viewport) <= 0.0 || CGRectGetHeight(viewport) <= 0.0) {
        viewport = bounds;
    }
    CGFloat margin = 8.0;
    CGFloat maxWidth = MAX(CGRectGetWidth(viewport) - margin * 2.0, 0.0);
    CGFloat maxHeight = MAX(CGRectGetHeight(viewport) - margin * 2.0, 0.0);
    CGFloat width = MIN(MAX(ceil(fitted.width) + 24.0, 88.0), maxWidth);
    CGFloat height = MIN(MAX(ceil(fitted.height), 44.0), maxHeight);
    if (width <= 0.0 || height <= 0.0) {
        return;
    }
    CGFloat x = CGRectGetMidX(rect) - width / 2.0;
    x = MAX(CGRectGetMinX(viewport) + margin,
            MIN(CGRectGetMaxX(viewport) - width - margin, x));
    CGFloat y = CGRectGetMaxY(rect) + margin;
    if (y + height > CGRectGetMaxY(viewport) - margin) {
        y = CGRectGetMinY(rect) - margin - height;
    }
    y = MAX(CGRectGetMinY(viewport) + margin,
            MIN(CGRectGetMaxY(viewport) - height - margin, y));
    pasteButton.frame = CGRectMake(round(x), round(y), width, height);
    [pasteButton addAction:[UIAction actionWithHandler:^(__kindof UIAction * _Nonnull action) {
      (void)action;
      KeelDismissLegacyPasteMenu();
      dispatch_async(dispatch_get_main_queue(), ^{
        KeelSendStandardPaste();
      });
    }]
     forControlEvents:UIControlEventTouchUpInside];
    [overlay addSubview:pasteButton];

    gKeelLegacyPasteOverlay = overlay;
    [webView addSubview:overlay];
}

static id gKeelPasteMenuController = nil;

static BOOL KeelReadAnchorNumber(NSDictionary *anchor,
                                 NSString *key,
                                 CGFloat *out) {
    id value = [anchor objectForKey:key];
    if (![value isKindOfClass:[NSNumber class]]) {
        return NO;
    }
    double number = [(NSNumber *)value doubleValue];
    if (!isfinite(number)) {
        return NO;
    }
    *out = (CGFloat)number;
    return YES;
}

static void KeelPresentPasteMenuOnMain(WKWebView *webView,
                                       NSDictionary *anchor) {
    if (webView == nil || ![anchor isKindOfClass:[NSDictionary class]]) {
        return;
    }
    CGFloat x = 0.0;
    CGFloat y = 0.0;
    CGFloat width = 0.0;
    CGFloat height = 0.0;
    if (!KeelReadAnchorNumber(anchor, @"x", &x) ||
        !KeelReadAnchorNumber(anchor, @"y", &y) ||
        !KeelReadAnchorNumber(anchor, @"width", &width) ||
        !KeelReadAnchorNumber(anchor, @"height", &height) ||
        width <= 0.0 || height <= 0.0) {
        return;
    }
    CGRect rect = CGRectIntersection(CGRectMake(x, y, width, height),
                                     webView.bounds);
    if (CGRectIsNull(rect) || rect.size.width <= 0.0 ||
        rect.size.height <= 0.0) {
        return;
    }
    CGFloat sourceX = CGRectGetMidX(rect);
    CGFloat sourceY = CGRectGetMidY(rect);
    CGFloat parsed = 0.0;
    if (KeelReadAnchorNumber(anchor, @"sourceX", &parsed)) {
        sourceX = parsed;
    }
    if (KeelReadAnchorNumber(anchor, @"sourceY", &parsed)) {
        sourceY = parsed;
    }
    sourceX = MAX(CGRectGetMinX(rect), MIN(CGRectGetMaxX(rect), sourceX));
    sourceY = MAX(CGRectGetMinY(rect), MIN(CGRectGetMaxY(rect), sourceY));
    if (![UIPasteboard generalPasteboard].hasStrings) {
        return;
    }
    // Bind the field that asked for the menu before presenting anything: the
    // fresh token lands only on an eligible editable field, and the menu is
    // shown only after that succeeds. A password/read-only/disabled field or
    // an overlay that took focus therefore never gets a paste menu.
    NSString *token = [NSString
        stringWithFormat:@"kpt-%llu", (unsigned long long)++gKeelPasteTargetToken];
    NSString *tokenJSON = KeelPasteJSONArrayString(token);
    if (tokenJSON == nil) {
        return;
    }
    gKeelPasteTargetWebView = webView;
    __weak WKWebView *weakWebView = webView;
    [webView evaluateJavaScript:KeelPasteTargetBindJS(tokenJSON)
              completionHandler:^(id result, NSError *error) {
                (void)error;
                if (![result isKindOfClass:[NSNumber class]] ||
                    ![(NSNumber *)result boolValue]) {
                  return;
                }
                WKWebView *targetWebView = weakWebView;
                if (targetWebView == nil) {
                  return;
                }
                if (@available(iOS 16.0, *)) {
                  if (gKeelPasteMenuController == nil) {
                    gKeelPasteMenuController =
                        [[KeelPasteMenuController alloc] init];
                  }
                  [(KeelPasteMenuController *)gKeelPasteMenuController
                      presentInWebView:targetWebView
                                  rect:rect
                           sourcePoint:CGPointMake(sourceX, sourceY)];
                  return;
                }
                KeelPresentLegacyPasteMenu(targetWebView, rect);
              }];
}

// Chat pages mirror the shared web header: a 32pt peer avatar beside the
// left-aligned name and short address. Other pages clear the titleView so
// the system keeps its centered title/subtitle.
@interface KeelNavTitleView : UIView
@property(nonatomic, strong) UIImageView *avatarView;
@property(nonatomic, strong) UILabel *titleLabel;
@property(nonatomic, strong) UILabel *subtitleLabel;
@end

@implementation KeelNavTitleView

- (instancetype)initWithFrame:(CGRect)frame {
    self = [super initWithFrame:frame];
    if (self != nil) {
        self.backgroundColor = [UIColor clearColor];
        self.opaque = NO;
        _avatarView = [[UIImageView alloc] initWithFrame:CGRectZero];
        _avatarView.contentMode = UIViewContentModeScaleAspectFill;
        _avatarView.layer.cornerRadius = 16.0;
        _avatarView.layer.masksToBounds = YES;
        _avatarView.backgroundColor = [UIColor colorWithWhite:0.5 alpha:0.18];
        [self addSubview:_avatarView];
        _titleLabel = [[UILabel alloc] initWithFrame:CGRectZero];
        _titleLabel.font = [UIFont systemFontOfSize:17.0 weight:UIFontWeightSemibold];
        _titleLabel.textColor = [UIColor labelColor];
        _titleLabel.lineBreakMode = NSLineBreakByTruncatingTail;
        _titleLabel.numberOfLines = 1;
        [self addSubview:_titleLabel];
        _subtitleLabel = [[UILabel alloc] initWithFrame:CGRectZero];
        if (@available(iOS 13.0, *)) {
            _subtitleLabel.font =
                [UIFont monospacedSystemFontOfSize:13.0 weight:UIFontWeightRegular];
        } else {
            _subtitleLabel.font = [UIFont systemFontOfSize:13.0];
        }
        _subtitleLabel.textColor = [UIColor secondaryLabelColor];
        _subtitleLabel.lineBreakMode = NSLineBreakByTruncatingTail;
        _subtitleLabel.numberOfLines = 1;
        [self addSubview:_subtitleLabel];
    }
    return self;
}

- (void)layoutSubviews {
    [super layoutSubviews];
    const CGFloat height = CGRectGetHeight(self.bounds);
    const CGFloat avatarSize = 32.0;
    const CGFloat gap = 10.0;
    self.avatarView.frame =
        CGRectMake(0.0, (height - avatarSize) / 2.0, avatarSize, avatarSize);
    const CGFloat textX = avatarSize + gap;
    const CGFloat textWidth = MAX(0.0, CGRectGetWidth(self.bounds) - textX);
    if (self.subtitleLabel.text.length > 0) {
        const CGFloat titleHeight = 21.0;
        const CGFloat subtitleHeight = 17.0;
        const CGFloat top = (height - titleHeight - subtitleHeight) / 2.0;
        self.titleLabel.frame = CGRectMake(textX, top, textWidth, titleHeight);
        self.subtitleLabel.frame =
            CGRectMake(textX, top + titleHeight, textWidth, subtitleHeight);
        self.subtitleLabel.hidden = NO;
    } else {
        self.titleLabel.frame = CGRectMake(textX, 0.0, textWidth, height);
        self.subtitleLabel.frame = CGRectZero;
        self.subtitleLabel.hidden = YES;
    }
}

@end

@implementation KeelChromeController

- (void)createViews {
    gKeelChromeOverlay = [[KeelChromeOverlayView alloc] initWithFrame:CGRectZero];
    gKeelChromeOverlay.backgroundColor = [UIColor clearColor];
    gKeelChromeOverlay.opaque = NO;

    gKeelNavBar = [[UINavigationBar alloc] initWithFrame:CGRectZero];
    gKeelNavBar.prefersLargeTitles = NO;
    gKeelNavBar.translucent = YES;
    gKeelNavBar.hidden = YES;
    // The bar sits over the WebView, so UIKit never detects the web scroller
    // and its scroll-edge appearance stays transparent. The web side reports
    // nav.scrolled and its --bar-bg/--line tokens; these views paint the bar
    // backdrop underneath the system bar once content scrolls under it.
    gKeelNavBackdrop = [[UIView alloc] initWithFrame:CGRectZero];
    gKeelNavBackdrop.backgroundColor = [UIColor clearColor];
    gKeelNavBackdrop.userInteractionEnabled = NO;
    gKeelNavBackdrop.hidden = YES;
    [gKeelChromeOverlay addSubview:gKeelNavBackdrop];
    gKeelNavBackdropLine = [[UIView alloc] initWithFrame:CGRectZero];
    gKeelNavBackdropLine.backgroundColor = [UIColor clearColor];
    gKeelNavBackdropLine.userInteractionEnabled = NO;
    gKeelNavBackdropLine.hidden = YES;
    [gKeelChromeOverlay addSubview:gKeelNavBackdropLine];
    gKeelNavItem = [[UINavigationItem alloc] initWithTitle:@""];
    gKeelNavBar.items = @[ gKeelNavItem ];
    gKeelNavTitleView =
        [[KeelNavTitleView alloc] initWithFrame:CGRectMake(0.0, 0.0, 240.0, 40.0)];
    [gKeelChromeOverlay addSubview:gKeelNavBar];

    gKeelTabBar = [[UITabBar alloc] initWithFrame:CGRectZero];
    gKeelTabBar.delegate = self;
    gKeelTabBar.hidden = YES;
    gKeelChatsItem =
        [[UITabBarItem alloc] initWithTitle:@""
                                      image:KeelTabImage(@"chats", NO)
                              selectedImage:KeelTabImage(@"chats", YES)];
    gKeelSettingsItem =
        [[UITabBarItem alloc] initWithTitle:@""
                                      image:KeelTabImage(@"settings", NO)
                              selectedImage:KeelTabImage(@"settings", YES)];
    gKeelTabBar.items = @[ gKeelChatsItem, gKeelSettingsItem ];
    gKeelTabBar.selectedItem = gKeelChatsItem;
    [gKeelChromeOverlay addSubview:gKeelTabBar];

    // The web sheet header marks its close button with data-native-close;
    // the shell draws the system close button over that box instead of the
    // web text button. A transparent hit button keeps the 44pt touch target.
    // iOS 26+ uses the Liquid Glass button configuration with an xmark glyph;
    // older systems fall back to the system close button type.
    if (@available(iOS 26.0, *)) {
        gKeelSheetCloseButton = [UIButton buttonWithType:UIButtonTypeSystem];
        UIButtonConfiguration *closeConfiguration =
            [UIButtonConfiguration glassButtonConfiguration];
        closeConfiguration.image = [UIImage systemImageNamed:@"xmark"];
        closeConfiguration.preferredSymbolConfigurationForImage =
            [UIImageSymbolConfiguration configurationWithPointSize:14.0
                                                            weight:UIImageSymbolWeightSemibold];
        closeConfiguration.cornerStyle = UIButtonConfigurationCornerStyleCapsule;
        closeConfiguration.buttonSize = UIButtonConfigurationSizeMedium;
        gKeelSheetCloseButton.configuration = closeConfiguration;
    } else {
        gKeelSheetCloseButton = [UIButton buttonWithType:UIButtonTypeClose];
    }
    gKeelSheetCloseButton.hidden = YES;
    gKeelSheetCloseButton.userInteractionEnabled = NO;
    gKeelSheetCloseButton.isAccessibilityElement = NO;
    gKeelSheetCloseButton.accessibilityElementsHidden = YES;
    [gKeelChromeOverlay addSubview:gKeelSheetCloseButton];

    gKeelSheetCloseHitButton = [UIButton buttonWithType:UIButtonTypeCustom];
    gKeelSheetCloseHitButton.backgroundColor = [UIColor clearColor];
    gKeelSheetCloseHitButton.hidden = YES;
    gKeelSheetCloseHitButton.isAccessibilityElement = YES;
    gKeelSheetCloseHitButton.accessibilityTraits = UIAccessibilityTraitButton;
    [gKeelSheetCloseHitButton addTarget:self
                                 action:@selector(handleSheetClose:)
                       forControlEvents:UIControlEventTouchUpInside];
    [gKeelChromeOverlay addSubview:gKeelSheetCloseHitButton];

    NSNotificationCenter *center = [NSNotificationCenter defaultCenter];
    [center addObserver:self
               selector:@selector(keyboardWillShow:)
                   name:UIKeyboardWillShowNotification
                 object:nil];
    [center addObserver:self
               selector:@selector(keyboardWillHide:)
                   name:UIKeyboardWillHideNotification
                 object:nil];
    [center addObserver:self
               selector:@selector(chromeLayoutNeeded:)
                   name:UIApplicationDidBecomeActiveNotification
                 object:nil];
    [center addObserver:self
               selector:@selector(chromeLayoutNeeded:)
                   name:UIWindowDidBecomeKeyNotification
                 object:nil];
    [center addObserver:self
               selector:@selector(appDidEnterBackground:)
                   name:UIApplicationDidEnterBackgroundNotification
                 object:nil];
    [center addObserver:self
               selector:@selector(appWillResignActive:)
                   name:UIApplicationWillResignActiveNotification
                 object:nil];
}

- (void)appDidEnterBackground:(NSNotification *)note {
    (void)note;
    // The legacy paste overlay lives on the WebView and must not outlive the
    // foreground interaction that presented it.
    if (![NSThread isMainThread]) {
        dispatch_async(dispatch_get_main_queue(), ^{
          KeelDismissLegacyPasteMenu();
        });
    } else {
        KeelDismissLegacyPasteMenu();
    }
    // Background/hidden lifecycle must fail closed even when it did not pass
    // through a Rust lock decision: preserve the baseline and mark inactive.
    (void)keel_app_badge_mark_inactive();
}

- (void)appWillResignActive:(NSNotification *)note {
    (void)note;
    if (![NSThread isMainThread]) {
        dispatch_async(dispatch_get_main_queue(), ^{
          KeelDismissLegacyPasteMenu();
        });
        return;
    }
    KeelDismissLegacyPasteMenu();
}

- (void)chromeLayoutNeeded:(NSNotification *)note {
    (void)note;
    if (![NSThread isMainThread]) {
        dispatch_async(dispatch_get_main_queue(), ^{
            [self chromeLayoutNeeded:nil];
        });
        return;
    }
    if (gKeelChromeOverlay != nil) {
        [gKeelChromeOverlay setNeedsLayout];
        [gKeelChromeOverlay layoutIfNeeded];
    }
    KeelReportChrome(NO);
}

- (NSArray<UIBarButtonItem *> *)barItemsForActions:(NSArray<NSDictionary *> *)actions {
    NSMutableArray<UIBarButtonItem *> *items = [NSMutableArray array];
    for (NSDictionary *action in actions) {
        NSString *actionId = [action objectForKey:@"id"];
        UIImage *image = KeelActionImage(actionId);
        UIBarButtonItem *item =
            image != nil
                ? [[UIBarButtonItem alloc] initWithImage:image
                                                   style:UIBarButtonItemStylePlain
                                                  target:self
                                                  action:@selector(handleBarAction:)]
                : [[UIBarButtonItem alloc] initWithTitle:actionId
                                                   style:UIBarButtonItemStylePlain
                                                  target:self
                                                  action:@selector(handleBarAction:)];
        NSString *label = [action objectForKey:@"label"];
        if ([label isKindOfClass:[NSString class]] && label.length > 0) {
            item.accessibilityLabel = label;
        }
        NSNumber *disabled = [action objectForKey:@"disabled"];
        if ([disabled isKindOfClass:[NSNumber class]]) {
            item.enabled = ![disabled boolValue];
        }
        objc_setAssociatedObject(item, &kKeelActionIDKey, actionId,
                                 OBJC_ASSOCIATION_COPY_NONATOMIC);
        [items addObject:item];
    }
    return items;
}

- (void)handleSheetClose:(UIButton *)sender {
    (void)sender;
    if (!gKeelSheetCloseVisible) {
        return;
    }
    KeelDismissLegacyPasteMenu();
    KeelSendEvent(@{@"type": @"action", @"id": @"close"});
}

- (void)handleBarAction:(UIBarButtonItem *)sender {
    KeelDismissLegacyPasteMenu();
    if (!gKeelNavVisible) {
        return;
    }
    NSString *actionId = objc_getAssociatedObject(sender, &kKeelActionIDKey);
    if (![actionId isKindOfClass:[NSString class]] ||
        !KeelIsKnownAction(actionId)) {
        return;
    }
    KeelSendEvent(@{@"type": @"action", @"id": actionId});
}

- (void)tabBar:(UITabBar *)tabBar didSelectItem:(UITabBarItem *)item {
    (void)tabBar;
    KeelDismissLegacyPasteMenu();
    if (!gKeelTabsVisible || gKeelKeyboardVisible) {
        return;
    }
    NSString *tab = item == gKeelSettingsItem ? @"settings" : @"chats";
    KeelSendEvent(@{@"type": @"tab", @"tab": tab});
}

- (void)keyboardWillShow:(NSNotification *)note {
    (void)note;
    if (![NSThread isMainThread]) {
        dispatch_async(dispatch_get_main_queue(), ^{
            [self keyboardWillShow:nil];
        });
        return;
    }
    if (gKeelKeyboardVisible) {
        return;
    }
    gKeelKeyboardVisible = YES;
    if (gKeelTabBar != nil) {
        gKeelTabBar.hidden = YES;
    }
    KeelReportChrome(YES);
}

- (void)keyboardWillHide:(NSNotification *)note {
    (void)note;
    if (![NSThread isMainThread]) {
        dispatch_async(dispatch_get_main_queue(), ^{
            [self keyboardWillHide:nil];
        });
        return;
    }
    if (!gKeelKeyboardVisible) {
        return;
    }
    gKeelKeyboardVisible = NO;
    if (gKeelTabBar != nil) {
        gKeelTabBar.hidden = !gKeelTabsVisible;
    }
    KeelReportChrome(YES);
}

- (void)userContentController:(WKUserContentController *)userContentController
      didReceiveScriptMessage:(WKScriptMessage *)message {
    (void)userContentController;
    if ([message.name isEqualToString:kKeelAppBadgeHandlerName]) {
        NSInteger count = 0;
        uint64_t generation = 0;
        if (!KeelParseBadgeRequest(message.body, &count, &generation)) {
            return;
        }
        if (![NSThread isMainThread]) {
            dispatch_async(dispatch_get_main_queue(), ^{
              if (!KeelAppBadgeForegroundAllowsCalibration()) {
                return;
              }
              (void)keel_app_badge_calibrate_and_apply(
                  (int64_t)count, generation, ^(uint64_t badge) {
                    KeelApplyAppBadgeOnMainNow((NSInteger)badge);
                  });
            });
            return;
        }
        if (!KeelAppBadgeForegroundAllowsCalibration()) {
            return;
        }
        (void)keel_app_badge_calibrate_and_apply(
            (int64_t)count, generation, ^(uint64_t badge) {
              KeelApplyAppBadgeOnMainNow((NSInteger)badge);
            });
        return;
    }
    if ([message.name isEqualToString:kKeelPasteDismissHandlerName]) {
        // The bound field lost focus, the page was hidden, or a page-route
        // change moved focus: remove the legacy overlay so it cannot outlive
        // its field or intercept touches on the next page.
        if (![NSThread isMainThread]) {
            dispatch_async(dispatch_get_main_queue(), ^{
              KeelDismissLegacyPasteMenu();
            });
            return;
        }
        KeelDismissLegacyPasteMenu();
        return;
    }
    if ([message.name isEqualToString:kKeelPasteHandlerName]) {
        if (![message.body isKindOfClass:[NSDictionary class]]) {
            return;
        }
        NSDictionary *anchor = (NSDictionary *)message.body;
        WKWebView *targetWebView = message.webView ?: KeelChromeWebView();
        // Always defer to the next main-queue turn: the message arrives while
        // the first tap is still focusing the field and raising the keyboard,
        // and a menu presented synchronously in that callback is dismissed
        // before it can appear.
        dispatch_async(dispatch_get_main_queue(), ^{
          KeelPresentPasteMenuOnMain(targetWebView, anchor);
        });
        return;
    }
    if (![message.name isEqualToString:kKeelChromeHandlerName]) {
        return;
    }
    id body = message.body;
    if (![body isKindOfClass:[NSDictionary class]]) {
        return;
    }
    NSDictionary *state = (NSDictionary *)body;
    if (![NSThread isMainThread]) {
        dispatch_async(dispatch_get_main_queue(), ^{
            [self applyStateOnMain:state];
        });
        return;
    }
    [self applyStateOnMain:state];
}

- (void)applyStateOnMain:(NSDictionary *)state {
    if (gKeelChromeOverlay == nil || gKeelNavBar == nil || gKeelTabBar == nil) {
        return;
    }
    id darkValue = [state objectForKey:@"dark"];
    if ([darkValue isKindOfClass:[NSNumber class]]) {
        gKeelChromeDark = [(NSNumber *)darkValue boolValue];
    }
    UIUserInterfaceStyle style = gKeelChromeDark ? UIUserInterfaceStyleDark
                                                 : UIUserInterfaceStyleLight;
    gKeelChromeOverlay.overrideUserInterfaceStyle = style;
    gKeelNavBar.overrideUserInterfaceStyle = style;
    gKeelTabBar.overrideUserInterfaceStyle = style;

    UIColor *tint =
        KeelColorFromHex(KeelTrimmedString([state objectForKey:@"accent"], 7));
    gKeelNavBar.tintColor = tint;
    gKeelTabBar.tintColor = tint;

    id insetsValue = [state objectForKey:@"insets"];
    if ([insetsValue isKindOfClass:[NSDictionary class]]) {
        NSDictionary *insets = (NSDictionary *)insetsValue;
        id topValue = [insets objectForKey:@"top"];
        if ([topValue isKindOfClass:[NSNumber class]]) {
            gKeelWebSafeTop = MAX(0.0, MIN(120.0, [(NSNumber *)topValue doubleValue]));
        }
        id bottomValue = [insets objectForKey:@"bottom"];
        if ([bottomValue isKindOfClass:[NSNumber class]]) {
            gKeelWebSafeBottom = MAX(0.0, MIN(80.0, [(NSNumber *)bottomValue doubleValue]));
        }
    }

    id navValue = [state objectForKey:@"nav"];
    NSDictionary *nav =
        [navValue isKindOfClass:[NSDictionary class]] ? (NSDictionary *)navValue : nil;
    id navVisibleValue = [nav objectForKey:@"visible"];
    BOOL navVisible = [navVisibleValue isKindOfClass:[NSNumber class]] &&
                      [(NSNumber *)navVisibleValue boolValue];
    NSString *title = KeelTrimmedString([nav objectForKey:@"title"], 200);
    NSString *subtitle = KeelTrimmedString([nav objectForKey:@"subtitle"], 120);
    id hasAvatarValue = [nav objectForKey:@"hasAvatar"];
    BOOL hasAvatar = [hasAvatarValue isKindOfClass:[NSNumber class]] &&
                     [(NSNumber *)hasAvatarValue boolValue];
    NSString *avatarData = KeelTrimmedString([nav objectForKey:@"avatar"], 400000);
    NSArray<UIBarButtonItem *> *leftItems =
        [self barItemsForActions:KeelActionArray([nav objectForKey:@"left"])];
    NSArray<UIBarButtonItem *> *rightItems =
        [self barItemsForActions:KeelActionArray([nav objectForKey:@"right"])];
    if (hasAvatar && gKeelNavTitleView != nil) {
        // Chat page: the system title stays empty and the custom titleView
        // mirrors the shared web header (avatar + name + short address).
        gKeelNavItem.title = @"";
        if (@available(iOS 26.0, *)) {
            gKeelNavItem.subtitle = nil;
        }
        gKeelNavTitleView.titleLabel.text = title;
        gKeelNavTitleView.subtitleLabel.text = subtitle;
        if (![avatarData isEqualToString:gKeelNavAvatarData]) {
            gKeelNavAvatarData = [avatarData copy];
            gKeelNavTitleView.avatarView.image =
                KeelAvatarImageFromDataURL(gKeelNavAvatarData);
        }
        if (gKeelNavItem.titleView != gKeelNavTitleView) {
            gKeelNavItem.titleView = gKeelNavTitleView;
        }
        [gKeelNavTitleView setNeedsLayout];
    } else {
        gKeelNavAvatarData = @"";
        if (gKeelNavItem.titleView != nil) {
            gKeelNavItem.titleView = nil;
        }
        gKeelNavItem.title = title;
        if (@available(iOS 26.0, *)) {
            gKeelNavItem.subtitle = subtitle.length > 0 ? subtitle : nil;
        }
    }
    gKeelNavItem.leftBarButtonItems = leftItems.count > 0 ? leftItems : nil;
    // rightBarButtonItems places the first item at the outer right edge.
    gKeelNavItem.rightBarButtonItems =
        rightItems.count > 0
            ? [[rightItems reverseObjectEnumerator] allObjects]
            : nil;
    gKeelNavVisible = navVisible;
    gKeelNavBar.hidden = !navVisible;
    id navScrolledValue = [nav objectForKey:@"scrolled"];
    gKeelNavScrolled = [navScrolledValue isKindOfClass:[NSNumber class]] &&
                       [(NSNumber *)navScrolledValue boolValue];
    BOOL showNavBackdrop = navVisible && gKeelNavScrolled;
    UIColor *barBackground =
        KeelColorFromHex(KeelTrimmedString([nav objectForKey:@"barBackground"], 9));
    if (barBackground != nil) {
        gKeelNavBackdrop.backgroundColor = barBackground;
    }
    UIColor *barLine =
        KeelColorFromHex(KeelTrimmedString([nav objectForKey:@"barLine"], 9));
    if (barLine != nil) {
        gKeelNavBackdropLine.backgroundColor = barLine;
    }
    gKeelNavBackdrop.hidden = !showNavBackdrop;
    gKeelNavBackdropLine.hidden = !showNavBackdrop;

    id tabsValue = [state objectForKey:@"tabs"];
    NSDictionary *tabs =
        [tabsValue isKindOfClass:[NSDictionary class]] ? (NSDictionary *)tabsValue : nil;
    id tabsVisibleValue = [tabs objectForKey:@"visible"];
    BOOL tabsVisible = [tabsVisibleValue isKindOfClass:[NSNumber class]] &&
                       [(NSNumber *)tabsVisibleValue boolValue];
    NSString *active = KeelTrimmedString([tabs objectForKey:@"active"], 16);
    NSString *badge = KeelTrimmedString([tabs objectForKey:@"badge"], 8);
    NSString *chatsLabel = KeelTrimmedString([tabs objectForKey:@"chats"], 40);
    NSString *settingsLabel = KeelTrimmedString([tabs objectForKey:@"settings"], 40);
    gKeelChatsItem.title = chatsLabel;
    gKeelSettingsItem.title = settingsLabel;
    gKeelChatsItem.badgeValue = badge.length > 0 ? badge : nil;
    BOOL settingsActive = [active isEqualToString:@"settings"];
    gKeelTabBar.selectedItem = settingsActive ? gKeelSettingsItem : gKeelChatsItem;
    gKeelTabsVisible = tabsVisible;
    gKeelTabBar.hidden = !tabsVisible || gKeelKeyboardVisible;

    id sheetCloseValue = [state objectForKey:@"sheetClose"];
    NSDictionary *sheetClose =
        [sheetCloseValue isKindOfClass:[NSDictionary class]]
            ? (NSDictionary *)sheetCloseValue
            : nil;
    id closeVisibleValue = [sheetClose objectForKey:@"visible"];
    BOOL closeVisible =
        [closeVisibleValue isKindOfClass:[NSNumber class]] &&
        [(NSNumber *)closeVisibleValue boolValue];
    CGFloat closeX = 0.0;
    CGFloat closeY = 0.0;
    CGFloat closeWidth = 0.0;
    CGFloat closeHeight = 0.0;
    closeVisible = closeVisible &&
                   KeelReadAnchorNumber(sheetClose, @"x", &closeX) &&
                   KeelReadAnchorNumber(sheetClose, @"y", &closeY) &&
                   KeelReadAnchorNumber(sheetClose, @"width", &closeWidth) &&
                   KeelReadAnchorNumber(sheetClose, @"height", &closeHeight) &&
                   closeWidth > 0.0 && closeHeight > 0.0;
    gKeelSheetCloseVisible = closeVisible;
    gKeelSheetCloseRect =
        closeVisible ? CGRectMake(closeX, closeY, closeWidth, closeHeight) : CGRectZero;
    NSString *closeLabel = KeelTrimmedString([sheetClose objectForKey:@"label"], 80);
    if (![closeLabel isEqualToString:gKeelSheetCloseLabel]) {
        gKeelSheetCloseLabel = [closeLabel copy];
        gKeelSheetCloseHitButton.accessibilityLabel =
            gKeelSheetCloseLabel.length > 0 ? gKeelSheetCloseLabel : nil;
    }
    gKeelSheetCloseButton.hidden = !closeVisible;
    gKeelSheetCloseHitButton.hidden = !closeVisible;
    id closeDisabledValue = [sheetClose objectForKey:@"disabled"];
    BOOL closeDisabled = [closeDisabledValue isKindOfClass:[NSNumber class]] &&
                         [(NSNumber *)closeDisabledValue boolValue];
    gKeelSheetCloseButton.enabled = !closeDisabled;
    gKeelSheetCloseHitButton.enabled = closeVisible && !closeDisabled;

    [gKeelChromeOverlay setNeedsLayout];
    [gKeelChromeOverlay layoutIfNeeded];
    KeelReportChrome(YES);
}

@end

static UIEdgeInsets KeelChromeSafeInsets(void) {
    UIEdgeInsets insets = UIEdgeInsetsZero;
    UIWindow *window = KeelChromeMainWindow();
    if (window != nil) {
        insets = window.safeAreaInsets;
        UIView *root = window.rootViewController.view;
        if (root != nil) {
            UIEdgeInsets rootInsets = root.safeAreaInsets;
            insets.top = MAX(insets.top, rootInsets.top);
            insets.bottom = MAX(insets.bottom, rootInsets.bottom);
            insets.left = MAX(insets.left, rootInsets.left);
            insets.right = MAX(insets.right, rootInsets.right);
        }
    }
    if (gKeelChromeOverlay != nil) {
        UIEdgeInsets overlayInsets = gKeelChromeOverlay.safeAreaInsets;
        insets.top = MAX(insets.top, overlayInsets.top);
        insets.bottom = MAX(insets.bottom, overlayInsets.bottom);
        insets.left = MAX(insets.left, overlayInsets.left);
        insets.right = MAX(insets.right, overlayInsets.right);
    }
    // UIKit sometimes reports zero insets for this shell's window/view
    // hierarchy; the page's measured env()/--keel-safe-bottom values are the
    // authoritative fallback.
    insets.top = MAX(insets.top, gKeelWebSafeTop);
    insets.bottom = MAX(insets.bottom, gKeelWebSafeBottom);
    return insets;
}

static void KeelLayoutChrome(void) {
    if (gKeelChromeOverlay == nil || gKeelNavBar == nil || gKeelTabBar == nil) {
        return;
    }
    CGFloat width = CGRectGetWidth(gKeelChromeOverlay.bounds);
    CGFloat height = CGRectGetHeight(gKeelChromeOverlay.bounds);
    if (width <= 0.0 || height <= 0.0) {
        return;
    }
    UIEdgeInsets safe = KeelChromeSafeInsets();
    gKeelAppliedSafeTop = safe.top;
    // Start the system bar below the status bar so UIKit cannot place the
    // title or items inside the status-bar band when bar safe insets are
    // unavailable.
    gKeelNavBar.frame = CGRectMake(0.0, safe.top, width, 44.0);
    if (gKeelNavBackdrop != nil) {
        gKeelNavBackdrop.frame = CGRectMake(0.0, safe.top, width, 44.0);
    }
    if (gKeelNavBackdropLine != nil) {
        gKeelNavBackdropLine.frame = CGRectMake(0.0, safe.top + 44.0, width, 1.0);
    }
    if (gKeelNavTitleView != nil) {
        // The bar centers a fixed-size titleView, so spanning the space
        // between the symmetric Back/Menu item lanes left-aligns its content
        // right after the back button like the Android web header.
        const CGFloat sideLane = 60.0;
        const CGFloat titleWidth = MAX(0.0, width - sideLane * 2.0);
        gKeelNavTitleView.frame = CGRectMake(0.0, 0.0, titleWidth, 40.0);
        [gKeelNavTitleView setNeedsLayout];
    }

    // On iOS 26+ UITabBar.sizeThatFits already reports the floating glass
    // bar's full height including its bottom margin; adding the safe-area
    // inset again would push it up. Older systems use the classic 49pt bar
    // plus the home-indicator inset.
    CGFloat tabHeight = 0.0;
    if (@available(iOS 26.0, *)) {
        CGSize fit = [gKeelTabBar sizeThatFits:CGSizeMake(width, CGFLOAT_MAX)];
        if (fit.height >= 40.0 && fit.height <= 140.0) {
            tabHeight = fit.height;
        }
    }
    if (tabHeight <= 0.0) {
        tabHeight = 49.0 + safe.bottom;
    }
    gKeelTabBar.frame = CGRectMake(0.0, height - tabHeight, width, tabHeight);

    if (gKeelSheetCloseButton != nil && gKeelSheetCloseHitButton != nil &&
        gKeelSheetCloseVisible && !CGRectIsEmpty(gKeelSheetCloseRect)) {
        // The web box is in CSS pixels (viewport points at zoom 1); clamp it
        // inside the overlay so a stale rect never strands the button.
        CGRect webRect = gKeelSheetCloseRect;
        webRect.origin.x =
            MAX(0.0, MIN(MAX(0.0, width - webRect.size.width), webRect.origin.x));
        webRect.origin.y =
            MAX(0.0, MIN(MAX(0.0, height - webRect.size.height), webRect.origin.y));
        CGSize glyph =
            [gKeelSheetCloseButton sizeThatFits:CGSizeMake(CGFLOAT_MAX, CGFLOAT_MAX)];
        if (glyph.width < 28.0 || glyph.height < 28.0) {
            glyph = CGSizeMake(30.0, 30.0);
        }
        CGFloat glyphX = CGRectGetMidX(webRect) - glyph.width / 2.0;
        CGFloat glyphY = CGRectGetMidY(webRect) - glyph.height / 2.0;
        gKeelSheetCloseButton.frame =
            CGRectMake(round(glyphX), round(glyphY), ceil(glyph.width), ceil(glyph.height));
        gKeelSheetCloseHitButton.frame = webRect;
    }
    KeelReportChrome(NO);
}

static void KeelReportChrome(BOOL force) {
    if (![NSThread isMainThread]) {
        dispatch_async(dispatch_get_main_queue(), ^{
            KeelReportChrome(force);
        });
        return;
    }
    WKWebView *webView = KeelChromeWebView();
    if (webView == nil || gKeelChromeOverlay == nil || gKeelNavBar == nil) {
        return;
    }
    BOOL navVisible = gKeelNavVisible && !gKeelNavBar.hidden;
    BOOL tabsVisible =
        gKeelTabsVisible && !gKeelKeyboardVisible && gKeelTabBar != nil &&
        !gKeelTabBar.hidden;
    BOOL sheetCloseVisible =
        gKeelSheetCloseVisible && gKeelSheetCloseButton != nil &&
        !gKeelSheetCloseButton.hidden;
    CGFloat navHeight = navVisible ? CGRectGetMaxY(gKeelNavBar.frame) : 0.0;
    CGFloat tabHeight = 0.0;
    if (tabsVisible) {
        tabHeight =
            MAX(0.0, CGRectGetHeight(gKeelChromeOverlay.bounds) -
                         CGRectGetMinY(gKeelTabBar.frame));
    }
    NSString *js = [NSString
        stringWithFormat:
            @"(function(){var d=document.documentElement;if(!d){return;}"
             "d.classList.toggle('keel-native-nav-visible',%@);"
             "d.classList.toggle('keel-native-tabs-visible',%@);"
             "d.classList.toggle('keel-native-close-visible',%@);"
             "d.style.setProperty('--keel-native-safe-top','%.1fpx');"
             "d.style.setProperty('--keel-native-nav-h','%.1fpx');"
             "d.style.setProperty('--keel-native-tab-h','%.1fpx');})();",
            navVisible ? @"true" : @"false",
            tabsVisible ? @"true" : @"false",
            sheetCloseVisible ? @"true" : @"false",
            (double)gKeelAppliedSafeTop, (double)navHeight, (double)tabHeight];
    if (!force && [js isEqualToString:gKeelLastChromeJS]) {
        return;
    }
    gKeelLastChromeJS = js;
    __weak WKWebView *weakWebView = webView;
    [webView evaluateJavaScript:js
              completionHandler:^(id result, NSError *error) {
                (void)result;
                if (error != nil && weakWebView != nil) {
                  // The document may still be loading; retry once after a
                  // short beat instead of leaving stale insets behind.
                  dispatch_after(
                      dispatch_time(DISPATCH_TIME_NOW, 100 * NSEC_PER_MSEC),
                      dispatch_get_main_queue(), ^{
                        gKeelLastChromeJS = @"";
                        KeelReportChrome(NO);
                      });
                }
              }];
}

static BOOL KeelEnsureOverlayInstalledOnMain(void) {
    UIWindow *window = KeelChromeMainWindow();
    if (window == nil) {
        return NO;
    }
    if (KeelChromeWebView() == nil) {
        return NO;
    }
    if (gKeelChromeController == nil) {
        gKeelChromeController = [[KeelChromeController alloc] init];
    }
    if (gKeelChromeOverlay == nil) {
        [gKeelChromeController createViews];
    }
    // Host in the root view controller's view so UIKit propagates the window
    // safe area insets to the bars (a direct window subview reported zero).
    UIView *host = window.rootViewController.view ?: window;
    if (gKeelChromeOverlay.superview != host) {
        [gKeelChromeOverlay removeFromSuperview];
        gKeelChromeOverlay.frame = host.bounds;
        gKeelChromeOverlay.autoresizingMask =
            UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
        [host addSubview:gKeelChromeOverlay];
    }
    [host bringSubviewToFront:gKeelChromeOverlay];
    [gKeelChromeOverlay setNeedsLayout];
    [gKeelChromeOverlay layoutIfNeeded];
    return YES;
}

static BOOL KeelEnsureHandlerInstalledOnMain(void) {
    UIWindow *window = KeelChromeMainWindow();
    if (window == nil) {
        return NO;
    }
    UIView *root = window.rootViewController.view ?: window;
    NSMutableArray<WKWebView *> *webViews = [NSMutableArray array];
    KeelCollectWebViews(root, webViews);
    if (webViews.count == 0) {
        return NO;
    }
    if (gKeelChromeController == nil) {
        gKeelChromeController = [[KeelChromeController alloc] init];
    }
    static const void *kInstalledKey = &kInstalledKey;
    BOOL complete = YES;
    for (WKWebView *webView in webViews) {
        WKUserContentController *controller = webView.configuration.userContentController;
        if (controller == nil) {
            complete = NO;
            continue;
        }
        if (@available(iOS 16.0, *)) {
            if (gKeelPasteMenuController == nil) {
                gKeelPasteMenuController =
                    [[KeelPasteMenuController alloc] init];
            }
            [(KeelPasteMenuController *)gKeelPasteMenuController
                attachToWebView:webView];
        }
        if (objc_getAssociatedObject(controller, kInstalledKey) != nil) {
            continue;
        }
        [controller addScriptMessageHandler:gKeelChromeController
                                       name:kKeelChromeHandlerName];
        [controller addScriptMessageHandler:gKeelChromeController
                                       name:kKeelAppBadgeHandlerName];
        [controller addScriptMessageHandler:gKeelChromeController
                                       name:kKeelPasteHandlerName];
        [controller addScriptMessageHandler:gKeelChromeController
                                       name:kKeelPasteDismissHandlerName];
        objc_setAssociatedObject(controller, kInstalledKey, @YES,
                                 OBJC_ASSOCIATION_RETAIN_NONATOMIC);
        if (objc_getAssociatedObject(controller, kInstalledKey) == nil) {
            complete = NO;
        }
    }
    return complete;
}

static void KeelInstallAttemptOnMain(void) {
    if (!KeelEnsureOverlayInstalledOnMain() ||
        !KeelEnsureHandlerInstalledOnMain()) {
        KeelScheduleChromeRetryOnMain();
        return;
    }
    WKWebView *webView = KeelChromeWebView();
    if (webView == nil) {
        KeelScheduleChromeRetryOnMain();
        return;
    }
    KeelSyncAppBadgeAuthorityOnMain();
    [webView
        evaluateJavaScript:
            @"(typeof window.__keelNativeChromeAttach === 'function') ? window.__keelNativeChromeAttach() : false"
       completionHandler:^(id result, NSError *error) {
         BOOL attached = error == nil && [result isKindOfClass:[NSNumber class]] &&
                         [(NSNumber *)result boolValue];
         if (attached) {
             gKeelChromeAttachAttempts = 0;
             KeelReportChrome(YES);
             return;
         }
         KeelScheduleChromeRetryOnMain();
       }];
}

static void KeelScheduleChromeRetryOnMain(void) {
    if (![NSThread isMainThread]) {
        dispatch_async(dispatch_get_main_queue(), ^{
            KeelScheduleChromeRetryOnMain();
        });
        return;
    }
    if (gKeelChromeRetryScheduled) {
        return;
    }
    gKeelChromeRetryScheduled = YES;
    const uint64_t token = ++gKeelChromeRetryToken;
    const int64_t delayMs = gKeelChromeAttachAttempts < kKeelChromeFastRetryAttempts
                                ? kKeelChromeFastRetryDelayMs
                                : kKeelChromeSlowRetryDelayMs;
    gKeelChromeAttachAttempts += 1;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, delayMs * NSEC_PER_MSEC),
                   dispatch_get_main_queue(), ^{
                     if (token != gKeelChromeRetryToken) {
                         return;
                     }
                     gKeelChromeRetryScheduled = NO;
                     KeelInstallAttemptOnMain();
                   });
}

void keel_native_chrome_install_bridge(void) {
    if (![NSThread isMainThread]) {
        dispatch_async(dispatch_get_main_queue(), ^{
            keel_native_chrome_install_bridge();
        });
        return;
    }
    // Each lifecycle call starts a fresh fast burst and invalidates any
    // pending slow retry. Repeated calls are idempotent.
    gKeelChromeAttachAttempts = 0;
    gKeelChromeRetryToken += 1;
    gKeelChromeRetryScheduled = NO;
    KeelInstallAttemptOnMain();
}
