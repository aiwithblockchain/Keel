#import <UserNotifications/UserNotifications.h>

#import "AppBadgeLedger.h"

@interface NotificationService : UNNotificationServiceExtension
@property(nonatomic, copy) void (^contentHandler)(UNNotificationContent *contentToDeliver);
@property(nonatomic, strong) UNNotificationContent *originalContent;
@property(nonatomic, strong) UNMutableNotificationContent *bestAttemptContent;
@property(nonatomic, assign) BOOL contentHandlerCalled;
@end

@implementation NotificationService

- (void)didReceiveNotificationRequest:(UNNotificationRequest *)request
                    withContentHandler:(void (^)(UNNotificationContent * _Nonnull))contentHandler {
    UNNotificationContent *originalContent = request.content;
    @synchronized(self) {
      self.originalContent = originalContent;
      self.contentHandler = contentHandler;
      self.bestAttemptContent = [originalContent mutableCopy];
      self.contentHandlerCalled = NO;
    }

    id midObject = originalContent.userInfo[@"mid"];
    NSString *mid = [midObject isKindOfClass:[NSString class]] ? (NSString *)midObject : nil;
    __weak typeof(self) weakSelf = self;
    (void)keel_app_badge_process_notification_mid(mid, ^(uint64_t badge) {
      __strong typeof(weakSelf) strongSelf = weakSelf;
      if (strongSelf == nil) {
          return;
      }
      @synchronized(strongSelf) {
        UNMutableNotificationContent *content = strongSelf.bestAttemptContent;
        if (content != nil) {
            content.badge = @(badge);
        }
      }
    });
    // Fail-closed leaves content.badge untouched and still delivers the
    // original generic notification (including userInfo.mid).
    [self deliverBestAttemptIfNeeded];
}

- (void)serviceExtensionTimeWillExpire {
    [self deliverBestAttemptIfNeeded];
}

- (void)deliverBestAttemptIfNeeded {
    void (^handler)(UNNotificationContent *) = nil;
    UNNotificationContent *content = nil;
    @synchronized(self) {
      if (self.contentHandlerCalled) {
          return;
      }
      self.contentHandlerCalled = YES;
      handler = self.contentHandler;
      self.contentHandler = nil;
      content = self.bestAttemptContent != nil ? self.bestAttemptContent : self.originalContent;
    }
    if (handler != nil && content != nil) {
        handler(content);
    }
}

@end
