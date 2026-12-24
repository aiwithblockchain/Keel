#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

// Host-test stub for the minimal UserNotifications surface
// AppBadgeDisplayReset.m uses. The test harness controls completion timing.
@interface UNUserNotificationCenter : NSObject
+ (instancetype)currentNotificationCenter;
- (void)removeAllDeliveredNotifications;
- (void)setBadgeCount:(NSInteger)count
    withCompletionHandler:(void (^ _Nullable)(NSError * _Nullable error))completionHandler;
@end

NS_ASSUME_NONNULL_END
