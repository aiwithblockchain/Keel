#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

// Host-test stub for the minimal UIKit surface AppBadgeDisplayReset.m uses.
// The test harness provides the implementation; no real UIApplication runs.
@interface UIApplication : NSObject
+ (instancetype)sharedApplication;
@property(nonatomic, assign) NSInteger applicationIconBadgeNumber;
@end

NS_ASSUME_NONNULL_END
