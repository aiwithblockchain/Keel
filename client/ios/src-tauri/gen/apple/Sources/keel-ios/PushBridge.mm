// Minimal UserNotifications/UIKit bridge for the Keel iOS shell (push phase B).
//
// The Rust platform crate calls the C functions below through `extern "C"`.
// This file owns only the Objective-C objects Apple requires on the main
// thread: the retained UNUserNotificationCenter delegate, the APNs callbacks
// added to tao's AppDelegate, the in-memory APNs token and permission reads.
// It never logs notification payloads, custom data, errors or token bytes.

#import "PushBridge.h"

#import <UIKit/UIKit.h>
#import <UserNotifications/UserNotifications.h>
#import <objc/runtime.h>

typedef void (*KeelPushCallback)(void);

@class KeelPushDelegate;
static __strong KeelPushDelegate *gDelegate = nil;
static KeelPushCallback gWakeHandler = NULL;
static BOOL gPendingWake = NO;
static KeelPushCallback gTokenHandler = NULL;
static BOOL gPendingToken = NO;
static KeelPushCallback gPermissionHandler = NULL;
static BOOL gPendingPermissionChange = NO;
static __strong NSData *gTokenData = nil;
static int32_t gCachedPermissionStatus = -1;
static __strong id gForegroundObserver = nil;
static __strong id gActiveObserver = nil;

static void KeelPushSignalWake(void);
static void KeelPushRecordToken(NSData *deviceToken);
static void KeelPushSignalPermissionChanged(void);
static void KeelPushStorePermissionStatus(int32_t status);

@interface KeelPushDelegate : NSObject <UNUserNotificationCenterDelegate>
@end

@implementation KeelPushDelegate

- (void)userNotificationCenter:(UNUserNotificationCenter *)center
       willPresentNotification:(UNNotification *)notification
         withCompletionHandler:(void (^)(UNNotificationPresentationOptions options))completionHandler {
    (void)center;
    (void)notification;
    // Foreground delivery is suppressed; the UI only gets the empty wake event
    // and refreshes through its existing sync path.
    KeelPushSignalWake();
    completionHandler(UNNotificationPresentationOptionNone);
}

- (void)userNotificationCenter:(UNUserNotificationCenter *)center
 didReceiveNotificationResponse:(UNNotificationResponse *)response
          withCompletionHandler:(void (^)(void))completionHandler {
    (void)center;
    if ([response.actionIdentifier isEqualToString:UNNotificationDefaultActionIdentifier]) {
        KeelPushSignalWake();
    }
    completionHandler();
}

@end

static void KeelPushSignalWake(void) {
    KeelPushCallback handler = NULL;
    @synchronized([KeelPushDelegate class]) {
        handler = gWakeHandler;
        if (handler == NULL) {
            gPendingWake = YES;
        }
    }
    if (handler != NULL) {
        handler();
    }
}

static void KeelPushRecordToken(NSData *deviceToken) {
    if (![deviceToken isKindOfClass:[NSData class]] || deviceToken.length == 0) {
        return;
    }
    KeelPushCallback handler = NULL;
    @synchronized([KeelPushDelegate class]) {
        gTokenData = [deviceToken copy];
        handler = gTokenHandler;
        if (handler == NULL) {
            gPendingToken = YES;
        }
    }
    if (handler != NULL) {
        handler();
    }
}

static void KeelAppDidRegisterRemote(id self, SEL _cmd, UIApplication *application, NSData *deviceToken) {
    (void)self;
    (void)_cmd;
    (void)application;
    KeelPushRecordToken(deviceToken);
}

static void KeelAppDidFailRemote(id self, SEL _cmd, UIApplication *application, NSError *error) {
    (void)self;
    (void)_cmd;
    (void)application;
    (void)error;
    // Keep any previously cached token: it may still be needed for the bounded
    // unregistration path after permission loss. No error text is logged.
}

static void KeelPushSignalPermissionChanged(void) {
    KeelPushCallback handler = NULL;
    @synchronized([KeelPushDelegate class]) {
        handler = gPermissionHandler;
        if (handler == NULL) {
            gPendingPermissionChange = YES;
        }
    }
    if (handler != NULL) {
        handler();
    }
}

static void KeelPushStorePermissionStatus(int32_t status) {
    int32_t previous = __atomic_exchange_n(&gCachedPermissionStatus, status, __ATOMIC_ACQ_REL);
    if (previous != status) {
        KeelPushSignalPermissionChanged();
    }
}

static void KeelPushRefreshPermissionOnMain(void) {
    [[UNUserNotificationCenter currentNotificationCenter]
        getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings *settings) {
            KeelPushStorePermissionStatus((int32_t)settings.authorizationStatus);
        }];
}

void keel_push_refresh_permission(void) {
    if (![NSThread isMainThread]) {
        dispatch_async(dispatch_get_main_queue(), ^{
            KeelPushRefreshPermissionOnMain();
        });
        return;
    }
    KeelPushRefreshPermissionOnMain();
}

void keel_push_install_delegate(void) {
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        gDelegate = [[KeelPushDelegate alloc] init];
        [UNUserNotificationCenter currentNotificationCenter].delegate = gDelegate;
        // Refresh on launch, foreground and every activation (including a
        // return from the system Settings app). Observers run on the main
        // queue and only schedule the async read.
        gForegroundObserver = [[NSNotificationCenter defaultCenter]
            addObserverForName:UIApplicationWillEnterForegroundNotification
                        object:nil
                         queue:[NSOperationQueue mainQueue]
                    usingBlock:^(NSNotification *note) {
                        (void)note;
                        keel_push_refresh_permission();
                    }];
        gActiveObserver = [[NSNotificationCenter defaultCenter]
            addObserverForName:UIApplicationDidBecomeActiveNotification
                        object:nil
                         queue:[NSOperationQueue mainQueue]
                    usingBlock:^(NSNotification *note) {
                        (void)note;
                        keel_push_refresh_permission();
                    }];
        keel_push_refresh_permission();
    });
}

void keel_push_install_app_delegate_methods(void) {
    if (![NSThread isMainThread]) {
        dispatch_async(dispatch_get_main_queue(), ^{
            keel_push_install_app_delegate_methods();
        });
        return;
    }
    UIApplication *application = [UIApplication sharedApplication];
    id<UIApplicationDelegate> delegate = application.delegate;
    if (delegate == nil) {
        return;
    }
    Class cls = object_getClass(delegate);
    SEL registerSelector = @selector(application:didRegisterForRemoteNotificationsWithDeviceToken:);
    if (class_getInstanceMethod(cls, registerSelector) == NULL) {
        class_addMethod(cls, registerSelector, (IMP)KeelAppDidRegisterRemote, "v@:@@");
    }
    SEL failSelector = @selector(application:didFailToRegisterForRemoteNotificationsWithError:);
    if (class_getInstanceMethod(cls, failSelector) == NULL) {
        class_addMethod(cls, failSelector, (IMP)KeelAppDidFailRemote, "v@:@@");
    }
}

void keel_push_set_wake_handler(KeelPushCallback handler) {
    BOOL notify = NO;
    @synchronized([KeelPushDelegate class]) {
        gWakeHandler = handler;
        if (handler != NULL && gPendingWake) {
            gPendingWake = NO;
            notify = YES;
        }
    }
    if (notify && handler != NULL) {
        handler();
    }
}

void keel_push_set_token_handler(KeelPushCallback handler) {
    BOOL notify = NO;
    @synchronized([KeelPushDelegate class]) {
        gTokenHandler = handler;
        if (handler != NULL && gPendingToken && gTokenData != nil) {
            gPendingToken = NO;
            notify = YES;
        }
    }
    if (notify && handler != NULL) {
        handler();
    }
}

void keel_push_set_permission_handler(KeelPushCallback handler) {
    BOOL notify = NO;
    @synchronized([KeelPushDelegate class]) {
        gPermissionHandler = handler;
        if (handler != NULL && gPendingPermissionChange) {
            gPendingPermissionChange = NO;
            notify = YES;
        }
    }
    if (notify && handler != NULL) {
        handler();
    }
}

int32_t keel_push_permission_status(void) {
    return __atomic_load_n(&gCachedPermissionStatus, __ATOMIC_ACQUIRE);
}

int32_t keel_push_permission_status_blocking(void) {
    dispatch_semaphore_t semaphore = dispatch_semaphore_create(0);
    __block int32_t status = -1;
    [[UNUserNotificationCenter currentNotificationCenter]
        getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings *settings) {
            status = (int32_t)settings.authorizationStatus;
            KeelPushStorePermissionStatus(status);
            dispatch_semaphore_signal(semaphore);
        }];
    if (dispatch_semaphore_wait(semaphore, dispatch_time(DISPATCH_TIME_NOW, 5 * NSEC_PER_SEC)) != 0) {
        return -1;
    }
    return status;
}

int32_t keel_push_request_permission(void) {
    dispatch_semaphore_t semaphore = dispatch_semaphore_create(0);
    __block int32_t outcome = -1;
    UNAuthorizationOptions options = UNAuthorizationOptionAlert | UNAuthorizationOptionBadge |
                                     UNAuthorizationOptionSound;
    [[UNUserNotificationCenter currentNotificationCenter]
        requestAuthorizationWithOptions:options
                      completionHandler:^(BOOL granted, NSError *error) {
                          if (error != nil) {
                              outcome = -1;
                              keel_push_refresh_permission();
                          } else {
                              outcome = granted ? 2 : 1;
                              KeelPushStorePermissionStatus(outcome);
                          }
                          dispatch_semaphore_signal(semaphore);
                      }];
    if (dispatch_semaphore_wait(semaphore, dispatch_time(DISPATCH_TIME_NOW, 180 * NSEC_PER_SEC)) != 0) {
        return -1;
    }
    return outcome;
}

static void KeelPushRegisterRemoteOnMain(void) {
    keel_push_install_app_delegate_methods();
    [[UIApplication sharedApplication] registerForRemoteNotifications];
    keel_push_refresh_permission();
}

int32_t keel_push_register_remote(void) {
    if ([NSThread isMainThread]) {
        KeelPushRegisterRemoteOnMain();
    } else {
        dispatch_async(dispatch_get_main_queue(), ^{
            KeelPushRegisterRemoteOnMain();
        });
    }
    return 0;
}

size_t keel_push_copy_token(uint8_t *buffer, size_t capacity) {
    if (buffer == NULL || capacity == 0) {
        return 0;
    }
    size_t length = 0;
    @synchronized([KeelPushDelegate class]) {
        if (gTokenData != nil) {
            NSUInteger tokenLength = gTokenData.length;
            if (tokenLength > 0 && tokenLength <= capacity) {
                [gTokenData getBytes:buffer length:tokenLength];
                length = (size_t)tokenLength;
            }
        }
    }
    return length;
}
