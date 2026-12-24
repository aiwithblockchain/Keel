#import "AppBadgeLedger.h"

#import <CoreFoundation/CoreFoundation.h>
#import <Foundation/Foundation.h>
#import <dispatch/dispatch.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <signal.h>
#include <stdatomic.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

static NSString *const kKeelBadgeLedgerFileName = @"keel-app-badge.json";
static NSString *const kKeelBadgeLockFileName = @"keel-app-badge.lock";
static NSString *const kKeelBadgeTombstoneFileName = @"keel-app-badge.tombstone";
static NSString *const kKeelBadgePendingFileName = @"keel-app-badge.pending";
static NSString *const kKeelBadgeAppGroupInfoKey = @"KeelAppGroupIdentifier";

static const uint64_t kKeelBadgeSchemaVersion = 1;
static const uint64_t kKeelBadgeMaxSafeInteger = 9007199254740991ULL;
static const NSUInteger kKeelBadgeMaxSeen = 128;
static const NSUInteger kKeelBadgeMaxLedgerBytes = 64 * 1024;
static const NSUInteger kKeelBadgeMaxMarkerBytes = 4 * 1024;
static const NSTimeInterval kKeelBadgeLockTimeout = 5.0;
static const NSTimeInterval kKeelBadgeTempMaxAge = 60.0;

static _Atomic uint64_t gKeelBadgeAuthorityGeneration = 1;
static _Atomic uint64_t gKeelBadgeArmedGeneration = 0;
static _Atomic NSUInteger gKeelBadgeTestFaults = KeelAppBadgeFaultNone;
static _Atomic uint64_t gKeelBadgeTempSequence = 0;

@interface KeelBadgeLedgerModel : NSObject
@property(nonatomic, assign) BOOL active;
@property(nonatomic, assign) uint64_t current;
@property(nonatomic, assign) uint64_t lastAuthorityAt;
@property(nonatomic, copy) NSArray<NSString *> *seenMid;
@end

@implementation KeelBadgeLedgerModel
@end

static NSLock *KeelBadgeProcessLock(void) {
    static NSLock *lock = nil;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
      lock = [[NSLock alloc] init];
    });
    return lock;
}

static NSString *KeelBadgeAppGroupContainerPath(void) {
    id groupValue = [[NSBundle mainBundle].infoDictionary objectForKey:kKeelBadgeAppGroupInfoKey];
    if (![groupValue isKindOfClass:[NSString class]]) {
        return nil;
    }
    NSString *groupIdentifier = (NSString *)groupValue;
    if (groupIdentifier.length <= 6 || ![groupIdentifier hasPrefix:@"group."]) {
        return nil;
    }
    NSURL *containerURL =
        [[NSFileManager defaultManager] containerURLForSecurityApplicationGroupIdentifier:groupIdentifier];
    if (containerURL == nil) {
        return nil;
    }
    BOOL isDirectory = NO;
    if (![[NSFileManager defaultManager] fileExistsAtPath:containerURL.path isDirectory:&isDirectory] ||
        !isDirectory) {
        return nil;
    }
    return containerURL.path;
}

static NSString *KeelBadgePath(NSString *dirPath, NSString *name) {
    return [dirPath stringByAppendingPathComponent:name];
}

static BOOL KeelBadgeIsCanonicalMid(id value) {
    if (![value isKindOfClass:[NSString class]]) {
        return NO;
    }
    NSString *mid = (NSString *)value;
    if (mid.length != 22) {
        return NO;
    }
    const char *bytes = mid.UTF8String;
    if (bytes == NULL || strlen(bytes) != 22) {
        return NO;
    }
    for (NSUInteger i = 0; i < 22; i++) {
        unsigned char c = (unsigned char)bytes[i];
        if (!((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_' ||
              c == '-')) {
            return NO;
        }
    }
    return YES;
}

static BOOL KeelBadgeIsBooleanNumber(id value) {
    if (![value isKindOfClass:[NSNumber class]]) {
        return NO;
    }
    return CFGetTypeID((__bridge CFTypeRef)value) == CFBooleanGetTypeID();
}

static BOOL KeelBadgeReadSafeInteger(id value, uint64_t *outValue) {
    if (![value isKindOfClass:[NSNumber class]] || KeelBadgeIsBooleanNumber(value)) {
        return NO;
    }
    const double raw = [(NSNumber *)value doubleValue];
    if (!isfinite(raw) || raw < 0.0 || floor(raw) != raw || raw > 9007199254740991.0) {
        return NO;
    }
    if (outValue != NULL) {
        *outValue = (uint64_t)raw;
    }
    return YES;
}

static uint64_t KeelBadgeNowMillis(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_REALTIME, &ts) != 0) {
        return 0;
    }
    uint64_t millis = (uint64_t)ts.tv_sec * 1000ULL + (uint64_t)(ts.tv_nsec / 1000000L);
    return millis == 0 ? 1 : millis;
}

static void KeelBadgeBumpGenerationLocked(void) {
    uint64_t current = atomic_load(&gKeelBadgeAuthorityGeneration);
    uint64_t next = (current == 0 || current == UINT64_MAX) ? 2 : current + 1;
    atomic_store(&gKeelBadgeAuthorityGeneration, next);
    atomic_store(&gKeelBadgeArmedGeneration, 0);
}

static BOOL KeelBadgeFsyncDirectory(NSString *dirPath) {
    int fd = open(dirPath.fileSystemRepresentation, O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    if (fd < 0) {
        return NO;
    }
    int rc = fsync(fd);
    int savedErrno = errno;
    close(fd);
    errno = savedErrno;
    return rc == 0;
}

static BOOL KeelBadgeSetProtectedAttributes(NSString *path) {
    NSURL *url = [NSURL fileURLWithPath:path];
    NSError *error = nil;
    if (![url setResourceValue:NSFileProtectionCompleteUntilFirstUserAuthentication
                        forKey:NSURLFileProtectionKey
                         error:&error]) {
        return NO;
    }
    error = nil;
    if (![url setResourceValue:@YES forKey:NSURLIsExcludedFromBackupKey error:&error]) {
        return NO;
    }
    return YES;
}

static void KeelBadgeCleanupStaleTempsLocked(NSString *dirPath) {
    NSError *error = nil;
    NSArray<NSString *> *names = [[NSFileManager defaultManager] contentsOfDirectoryAtPath:dirPath error:&error];
    if (names == nil) {
        return;
    }
    time_t now = time(NULL);
    for (NSString *name in names) {
        if (![name hasPrefix:@"keel-app-badge."]) {
            continue;
        }
        NSRange tmpRange = [name rangeOfString:@".tmp-" options:NSBackwardsSearch];
        if (tmpRange.location == NSNotFound) {
            continue;
        }
        NSString *suffix = [name substringFromIndex:NSMaxRange(tmpRange)];
        NSRange dashRange = [suffix rangeOfString:@"-"];
        NSString *pidString = dashRange.location == NSNotFound ? suffix : [suffix substringToIndex:dashRange.location];
        if (pidString.length == 0) {
            continue;
        }
        long long pidValue = 0;
        BOOL validDigits = YES;
        for (NSUInteger i = 0; i < pidString.length; i++) {
            unichar c = [pidString characterAtIndex:i];
            if (c < '0' || c > '9') {
                validDigits = NO;
                break;
            }
            pidValue = pidValue * 10 + (long long)(c - '0');
            if (pidValue > INT_MAX) {
                validDigits = NO;
                break;
            }
        }
        if (!validDigits || pidValue <= 0) {
            continue;
        }
        NSString *tempPath = KeelBadgePath(dirPath, name);
        struct stat st;
        if (lstat(tempPath.fileSystemRepresentation, &st) != 0) {
            continue;
        }
        if (!S_ISREG(st.st_mode)) {
            continue;
        }
        if ((double)(now - st.st_mtime) < kKeelBadgeTempMaxAge) {
            continue;
        }
        pid_t pid = (pid_t)pidValue;
        if (kill(pid, 0) == 0) {
            continue;
        }
        if (errno == EPERM) {
            continue;
        }
        if (errno == ESRCH) {
            (void)unlink(tempPath.fileSystemRepresentation);
        }
    }
}

static int KeelBadgeAcquireFileLock(NSString *dirPath, NSUInteger faults) {
    if ((faults & KeelAppBadgeFaultLockTimeout) != 0) {
        return -1;
    }
    NSString *lockPath = KeelBadgePath(dirPath, kKeelBadgeLockFileName);
    int fd = open(lockPath.fileSystemRepresentation, O_CREAT | O_RDWR | O_CLOEXEC, 0600);
    if (fd < 0) {
        return -1;
    }
    if (fchmod(fd, 0600) != 0) {
        close(fd);
        return -1;
    }
    (void)KeelBadgeSetProtectedAttributes(lockPath);
    struct timespec start;
    if (clock_gettime(CLOCK_MONOTONIC, &start) != 0) {
        close(fd);
        return -1;
    }
    for (;;) {
        if (flock(fd, LOCK_EX | LOCK_NB) == 0) {
            return fd;
        }
        if (errno != EWOULDBLOCK && errno != EAGAIN && errno != EINTR) {
            close(fd);
            return -1;
        }
        struct timespec now;
        if (clock_gettime(CLOCK_MONOTONIC, &now) != 0) {
            close(fd);
            return -1;
        }
        double elapsed = (double)(now.tv_sec - start.tv_sec) + (double)(now.tv_nsec - start.tv_nsec) / 1000000000.0;
        if (elapsed >= kKeelBadgeLockTimeout) {
            close(fd);
            return -1;
        }
        usleep(20 * 1000);
    }
}

static void KeelBadgeReleaseFileLock(int fd) {
    if (fd >= 0) {
        (void)flock(fd, LOCK_UN);
        close(fd);
    }
}

static BOOL KeelBadgeAtomicWrite(NSString *path, NSData *data, NSString *dirPath, NSUInteger faults,
                                 KeelAppBadgeFault fault) {
    if (data == nil) {
        return NO;
    }
    if (fault != KeelAppBadgeFaultNone && (faults & fault) != 0) {
        return NO;
    }
    uint64_t seq = atomic_fetch_add(&gKeelBadgeTempSequence, 1) + 1;
    NSString *tempName =
        [NSString stringWithFormat:@"%@.tmp-%d-%llu", path.lastPathComponent, (int)getpid(), (unsigned long long)seq];
    NSString *tempPath = KeelBadgePath(dirPath, tempName);
    int fd = open(tempPath.fileSystemRepresentation, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0600);
    if (fd < 0) {
        return NO;
    }
    BOOL ok = YES;
    if (fchmod(fd, 0600) != 0) {
        ok = NO;
    }
    const uint8_t *bytes = (const uint8_t *)data.bytes;
    NSUInteger remaining = data.length;
    while (ok && remaining > 0) {
        ssize_t written = write(fd, bytes, remaining);
        if (written < 0) {
            if (errno == EINTR) {
                continue;
            }
            ok = NO;
            break;
        }
        if (written == 0) {
            ok = NO;
            break;
        }
        bytes += written;
        remaining -= (NSUInteger)written;
    }
    if (ok && !KeelBadgeSetProtectedAttributes(tempPath)) {
        ok = NO;
    }
    if (ok && fsync(fd) != 0) {
        ok = NO;
    }
    if (close(fd) != 0) {
        ok = NO;
    }
    if (ok && rename(tempPath.fileSystemRepresentation, path.fileSystemRepresentation) != 0) {
        ok = NO;
    }
    if (!ok) {
        (void)unlink(tempPath.fileSystemRepresentation);
        return NO;
    }
    if (!KeelBadgeFsyncDirectory(dirPath)) {
        return NO;
    }
    return YES;
}

static BOOL KeelBadgeRemoveFile(NSString *path, NSString *dirPath, NSUInteger faults, KeelAppBadgeFault fault) {
    if (fault != KeelAppBadgeFaultNone && (faults & fault) != 0) {
        return NO;
    }
    if (unlink(path.fileSystemRepresentation) != 0) {
        return errno == ENOENT ? YES : NO;
    }
    return KeelBadgeFsyncDirectory(dirPath);
}

static BOOL KeelBadgeReadRegularFile(NSString *path, NSUInteger maxBytes, BOOL *outExists, NSData **outData) {
    if (outExists != NULL) {
        *outExists = NO;
    }
    if (outData != NULL) {
        *outData = nil;
    }
    struct stat lst;
    if (lstat(path.fileSystemRepresentation, &lst) != 0) {
        return errno == ENOENT ? YES : NO;
    }
    if (!S_ISREG(lst.st_mode)) {
        return NO;
    }
    int fd = open(path.fileSystemRepresentation, O_RDONLY | O_CLOEXEC | O_NOFOLLOW);
    if (fd < 0) {
        return NO;
    }
    struct stat st;
    if (fstat(fd, &st) != 0 || !S_ISREG(st.st_mode) || st.st_size < 0 || (uint64_t)st.st_size > (uint64_t)maxBytes) {
        close(fd);
        return NO;
    }
    NSMutableData *data = [NSMutableData data];
    uint8_t buffer[4096];
    for (;;) {
        ssize_t n = read(fd, buffer, sizeof(buffer));
        if (n < 0) {
            if (errno == EINTR) {
                continue;
            }
            close(fd);
            return NO;
        }
        if (n == 0) {
            break;
        }
        if (data.length + (NSUInteger)n > maxBytes) {
            close(fd);
            return NO;
        }
        [data appendBytes:buffer length:(NSUInteger)n];
    }
    close(fd);
    if (outExists != NULL) {
        *outExists = YES;
    }
    if (outData != NULL) {
        *outData = [data copy];
    }
    return YES;
}

static BOOL KeelBadgeMarkerBlocks(NSString *path, NSString *expectedKind, NSUInteger faults) {
    if ((faults & KeelAppBadgeFaultReadMarkers) != 0) {
        return YES;
    }
    BOOL exists = NO;
    NSData *data = nil;
    if (!KeelBadgeReadRegularFile(path, kKeelBadgeMaxMarkerBytes, &exists, &data)) {
        return YES;
    }
    if (!exists) {
        return NO;
    }
    if (data.length == 0) {
        return YES;
    }
    id object = [NSJSONSerialization JSONObjectWithData:data options:0 error:NULL];
    if (![object isKindOfClass:[NSDictionary class]]) {
        return YES;
    }
    NSDictionary *dict = (NSDictionary *)object;
    uint64_t schemaVersion = 0;
    if (!KeelBadgeReadSafeInteger(dict[@"schemaVersion"], &schemaVersion) || schemaVersion != kKeelBadgeSchemaVersion) {
        return YES;
    }
    id kind = dict[@"kind"];
    if (![kind isKindOfClass:[NSString class]] || ![(NSString *)kind isEqualToString:expectedKind]) {
        return YES;
    }
    // Present (and well-formed) marker still fails closed.
    return YES;
}

static BOOL KeelBadgeMarkersBlockLocked(NSString *dirPath, NSUInteger faults) {
    if (KeelBadgeMarkerBlocks(KeelBadgePath(dirPath, kKeelBadgeTombstoneFileName), @"tombstone", faults)) {
        return YES;
    }
    if (KeelBadgeMarkerBlocks(KeelBadgePath(dirPath, kKeelBadgePendingFileName), @"pending", faults)) {
        return YES;
    }
    return NO;
}

static BOOL KeelBadgeWriteMarkerLocked(NSString *dirPath, NSString *fileName, NSString *kind, NSUInteger faults,
                                       KeelAppBadgeFault fault) {
    NSDictionary *payload = @{@"schemaVersion" : @(kKeelBadgeSchemaVersion), @"kind" : kind};
    NSData *data = [NSJSONSerialization dataWithJSONObject:payload options:0 error:NULL];
    if (data == nil) {
        return NO;
    }
    return KeelBadgeAtomicWrite(KeelBadgePath(dirPath, fileName), data, dirPath, faults, fault);
}

static KeelBadgeLedgerModel *KeelBadgeParseLedgerData(NSData *data) {
    if (data == nil || data.length == 0 || data.length > kKeelBadgeMaxLedgerBytes) {
        return nil;
    }
    id object = [NSJSONSerialization JSONObjectWithData:data options:0 error:NULL];
    if (![object isKindOfClass:[NSDictionary class]]) {
        return nil;
    }
    NSDictionary *dict = (NSDictionary *)object;
    NSSet<NSString *> *allowedKeys =
        [NSSet setWithArray:@[ @"schemaVersion", @"active", @"current", @"seenMid", @"lastAuthorityAt" ]];
    if (![[NSSet setWithArray:dict.allKeys] isSubsetOfSet:allowedKeys]) {
        return nil;
    }
    uint64_t schemaVersion = 0;
    if (!KeelBadgeReadSafeInteger(dict[@"schemaVersion"], &schemaVersion) || schemaVersion != kKeelBadgeSchemaVersion) {
        return nil;
    }
    id activeValue = dict[@"active"];
    if (!KeelBadgeIsBooleanNumber(activeValue)) {
        return nil;
    }
    uint64_t current = 0;
    if (!KeelBadgeReadSafeInteger(dict[@"current"], &current)) {
        return nil;
    }
    uint64_t lastAuthorityAt = 0;
    if (!KeelBadgeReadSafeInteger(dict[@"lastAuthorityAt"], &lastAuthorityAt)) {
        return nil;
    }
    id seenValue = dict[@"seenMid"];
    if (![seenValue isKindOfClass:[NSArray class]]) {
        return nil;
    }
    NSArray *seenArray = (NSArray *)seenValue;
    if (seenArray.count > kKeelBadgeMaxSeen) {
        return nil;
    }
    NSMutableArray<NSString *> *seen = [NSMutableArray arrayWithCapacity:seenArray.count];
    for (id item in seenArray) {
        if (!KeelBadgeIsCanonicalMid(item)) {
            return nil;
        }
        [seen addObject:(NSString *)item];
    }
    KeelBadgeLedgerModel *model = [[KeelBadgeLedgerModel alloc] init];
    model.active = [(NSNumber *)activeValue boolValue];
    model.current = current;
    model.lastAuthorityAt = lastAuthorityAt;
    model.seenMid = [seen copy];
    return model;
}

static NSData *KeelBadgeSerializeLedger(KeelBadgeLedgerModel *model) {
    if (model == nil || model.seenMid == nil) {
        return nil;
    }
    NSDictionary *payload = @{
        @"schemaVersion" : [NSNumber numberWithUnsignedLongLong:kKeelBadgeSchemaVersion],
        @"active" : [NSNumber numberWithBool:model.active],
        @"current" : [NSNumber numberWithUnsignedLongLong:model.current],
        @"seenMid" : model.seenMid,
        @"lastAuthorityAt" : [NSNumber numberWithUnsignedLongLong:model.lastAuthorityAt],
    };
    return [NSJSONSerialization dataWithJSONObject:payload options:0 error:NULL];
}

static KeelBadgeLedgerModel *KeelBadgeReadLedgerLocked(NSString *dirPath, NSUInteger faults) {
    if ((faults & KeelAppBadgeFaultReadLedger) != 0) {
        return nil;
    }
    BOOL exists = NO;
    NSData *data = nil;
    if (!KeelBadgeReadRegularFile(KeelBadgePath(dirPath, kKeelBadgeLedgerFileName), kKeelBadgeMaxLedgerBytes, &exists,
                                  &data)) {
        return nil;
    }
    if (!exists || data == nil) {
        return nil;
    }
    return KeelBadgeParseLedgerData(data);
}

static BOOL KeelBadgeWriteLedgerLocked(NSString *dirPath, KeelBadgeLedgerModel *model, NSUInteger faults) {
    NSData *data = KeelBadgeSerializeLedger(model);
    if (data == nil) {
        return NO;
    }
    return KeelBadgeAtomicWrite(KeelBadgePath(dirPath, kKeelBadgeLedgerFileName), data, dirPath, faults,
                                KeelAppBadgeFaultWriteLedger);
}

static KeelBadgeLedgerModel *KeelBadgeEmptyLedger(void) {
    KeelBadgeLedgerModel *empty = [[KeelBadgeLedgerModel alloc] init];
    empty.active = NO;
    empty.current = 0;
    empty.lastAuthorityAt = 0;
    empty.seenMid = @[];
    return empty;
}

static BOOL KeelBadgeDisableLedgerLocked(NSString *dirPath, NSUInteger faults) {
    if (KeelBadgeWriteLedgerLocked(dirPath, KeelBadgeEmptyLedger(), faults)) {
        return YES;
    }
    if ((faults & KeelAppBadgeFaultRemoveLedger) != 0) {
        return NO;
    }
    NSString *ledgerPath = KeelBadgePath(dirPath, kKeelBadgeLedgerFileName);
    if (unlink(ledgerPath.fileSystemRepresentation) != 0) {
        return errno == ENOENT ? YES : NO;
    }
    return KeelBadgeFsyncDirectory(dirPath);
}

static BOOL KeelBadgeResetLocked(NSString *dirPath, NSUInteger faults, BOOL bumpGeneration) {
    if (bumpGeneration) {
        KeelBadgeBumpGenerationLocked();
    }
    BOOL pendingOk = KeelBadgeWriteMarkerLocked(dirPath, kKeelBadgePendingFileName, @"pending", faults,
                                                KeelAppBadgeFaultWriteSharedPending);
    if (!pendingOk) {
        // V5-N1: pending write failed. Still try to install tombstone and make
        // the old ledger unusable so NSE cannot read a live baseline.
        (void)KeelBadgeWriteMarkerLocked(dirPath, kKeelBadgeTombstoneFileName, @"tombstone", faults,
                                         KeelAppBadgeFaultWriteTombstone);
        (void)KeelBadgeDisableLedgerLocked(dirPath, faults);
        return NO;
    }
    BOOL tombstoneOk = KeelBadgeWriteMarkerLocked(dirPath, kKeelBadgeTombstoneFileName, @"tombstone", faults,
                                                  KeelAppBadgeFaultWriteTombstone);
    if (!tombstoneOk) {
        // F1: shared pending already blocks NSE; still disable the old ledger
        // as a second fail-closed layer and keep pending for retry.
        (void)KeelBadgeDisableLedgerLocked(dirPath, faults);
        return NO;
    }
    if (!KeelBadgeWriteLedgerLocked(dirPath, KeelBadgeEmptyLedger(), faults)) {
        return NO;
    }
    if (!KeelBadgeRemoveFile(KeelBadgePath(dirPath, kKeelBadgeTombstoneFileName), dirPath, faults,
                             KeelAppBadgeFaultRemoveTombstone)) {
        return NO;
    }
    if (!KeelBadgeRemoveFile(KeelBadgePath(dirPath, kKeelBadgePendingFileName), dirPath, faults,
                             KeelAppBadgeFaultRemoveSharedPending)) {
        return NO;
    }
    return YES;
}

static BOOL KeelBadgeBeginAccountDeleteLocked(NSString *dirPath, NSUInteger faults) {
    KeelBadgeBumpGenerationLocked();
    BOOL pendingOk = KeelBadgeWriteMarkerLocked(dirPath, kKeelBadgePendingFileName, @"pending", faults,
                                                KeelAppBadgeFaultWriteSharedPending);
    if (!pendingOk) {
        (void)KeelBadgeWriteMarkerLocked(dirPath, kKeelBadgeTombstoneFileName, @"tombstone", faults,
                                         KeelAppBadgeFaultWriteTombstone);
        (void)KeelBadgeDisableLedgerLocked(dirPath, faults);
        return NO;
    }
    BOOL tombstoneOk = KeelBadgeWriteMarkerLocked(dirPath, kKeelBadgeTombstoneFileName, @"tombstone", faults,
                                                  KeelAppBadgeFaultWriteTombstone);
    if (!tombstoneOk) {
        (void)KeelBadgeDisableLedgerLocked(dirPath, faults);
        return NO;
    }
    KeelBadgeLedgerModel *model = KeelBadgeReadLedgerLocked(dirPath, faults);
    if (model == nil) {
        model = KeelBadgeEmptyLedger();
    }
    model.active = NO;
    model.current = 0;
    model.lastAuthorityAt = 0;
    if (!KeelBadgeWriteLedgerLocked(dirPath, model, faults)) {
        (void)KeelBadgeDisableLedgerLocked(dirPath, faults);
        return NO;
    }
    // Markers stay installed while account deletion is in progress; the final
    // erase/reset path clears them after the ledger is inactive/empty.
    return YES;
}

static void KeelBadgeWriteTombstoneAndBumpLocked(NSString *dirPath, NSUInteger faults) {
    KeelBadgeBumpGenerationLocked();
    BOOL pendingOk = KeelBadgeWriteMarkerLocked(dirPath, kKeelBadgePendingFileName, @"pending", faults,
                                                KeelAppBadgeFaultWriteSharedPending);
    if (!pendingOk) {
        (void)KeelBadgeWriteMarkerLocked(dirPath, kKeelBadgeTombstoneFileName, @"tombstone", faults,
                                         KeelAppBadgeFaultWriteTombstone);
        (void)KeelBadgeDisableLedgerLocked(dirPath, faults);
        return;
    }
    BOOL tombstoneOk = KeelBadgeWriteMarkerLocked(dirPath, kKeelBadgeTombstoneFileName, @"tombstone", faults,
                                                  KeelAppBadgeFaultWriteTombstone);
    if (!tombstoneOk) {
        (void)KeelBadgeDisableLedgerLocked(dirPath, faults);
        return;
    }
}

static BOOL KeelBadgeCleanupOrphansLocked(NSString *dirPath, NSUInteger faults) {
    if ((faults & KeelAppBadgeFaultReadMarkers) != 0) {
        return NO;
    }
    NSString *tombstonePath = KeelBadgePath(dirPath, kKeelBadgeTombstoneFileName);
    NSString *pendingPath = KeelBadgePath(dirPath, kKeelBadgePendingFileName);
    BOOL tombstoneBlocks = KeelBadgeMarkerBlocks(tombstonePath, @"tombstone", faults);
    BOOL pendingBlocks = KeelBadgeMarkerBlocks(pendingPath, @"pending", faults);
    if (!tombstoneBlocks && !pendingBlocks) {
        return YES;
    }
    KeelBadgeLedgerModel *model = KeelBadgeReadLedgerLocked(dirPath, faults);
    BOOL inactiveEmpty = model != nil && !model.active && model.current == 0 && model.lastAuthorityAt == 0 &&
                         model.seenMid.count == 0;
    if (!inactiveEmpty) {
        // V5-N2: shared pending/tombstone with a still-active or invalid ledger
        // retries the full reset instead of merely unlinking the markers.
        return KeelBadgeResetLocked(dirPath, faults, YES);
    }
    BOOL ok = YES;
    if (tombstoneBlocks) {
        if (!KeelBadgeRemoveFile(tombstonePath, dirPath, faults, KeelAppBadgeFaultRemoveTombstone)) {
            ok = NO;
        }
    }
    if (pendingBlocks) {
        if (!KeelBadgeRemoveFile(pendingPath, dirPath, faults, KeelAppBadgeFaultRemoveSharedPending)) {
            ok = NO;
        }
    }
    return ok;
}

static BOOL KeelBadgeMarkInactiveLocked(NSString *dirPath, NSUInteger faults) {
    if (KeelBadgeMarkersBlockLocked(dirPath, faults)) {
        return NO;
    }
    KeelBadgeLedgerModel *model = KeelBadgeReadLedgerLocked(dirPath, faults);
    if (model == nil) {
        return NO;
    }
    model.active = NO;
    return KeelBadgeWriteLedgerLocked(dirPath, model, faults);
}

static BOOL KeelBadgeCalibrateLocked(NSString *dirPath, int64_t count, uint64_t generation, NSUInteger faults,
                                     KeelAppBadgeApplyBlock applyBadge) {
    if (count < 0 || (uint64_t)count > kKeelBadgeMaxSafeInteger || generation == 0) {
        return NO;
    }
    if (KeelBadgeMarkersBlockLocked(dirPath, faults)) {
        return NO;
    }
    uint64_t authorityGeneration = atomic_load(&gKeelBadgeAuthorityGeneration);
    uint64_t armedGeneration = atomic_load(&gKeelBadgeArmedGeneration);
    if (armedGeneration == 0 || generation != authorityGeneration || generation != armedGeneration) {
        return NO;
    }
    KeelBadgeLedgerModel *model = KeelBadgeReadLedgerLocked(dirPath, faults);
    if (model == nil) {
        return NO;
    }
    uint64_t now = KeelBadgeNowMillis();
    if (now == 0) {
        return NO;
    }
    model.active = YES;
    model.current = (uint64_t)count;
    model.lastAuthorityAt = now;
    if (!KeelBadgeWriteLedgerLocked(dirPath, model, faults)) {
        return NO;
    }
    if (applyBadge != nil) {
        applyBadge(model.current);
    }
    return YES;
}

static KeelAppBadgeNSEOutcome KeelBadgeProcessNotificationLocked(NSString *dirPath, NSString *mid, NSUInteger faults,
                                                                 KeelAppBadgeApplyBlock applyBadge) {
    if (KeelBadgeMarkersBlockLocked(dirPath, faults)) {
        return KeelAppBadgeNSEOutcomeFailClosed;
    }
    KeelBadgeLedgerModel *model = KeelBadgeReadLedgerLocked(dirPath, faults);
    if (model == nil || model.lastAuthorityAt == 0) {
        return KeelAppBadgeNSEOutcomeFailClosed;
    }
    BOOL alreadySeen = [model.seenMid containsObject:mid];
    if (model.active) {
        BOOL changed = NO;
        if (!alreadySeen) {
            NSMutableArray<NSString *> *seen = [model.seenMid mutableCopy];
            [seen addObject:mid];
            if (seen.count > kKeelBadgeMaxSeen) {
                [seen removeObjectsInRange:NSMakeRange(0, seen.count - kKeelBadgeMaxSeen)];
            }
            model.seenMid = [seen copy];
            changed = YES;
        }
        if (changed && !KeelBadgeWriteLedgerLocked(dirPath, model, faults)) {
            return KeelAppBadgeNSEOutcomeFailClosed;
        }
        if (applyBadge != nil) {
            applyBadge(model.current);
        }
        return KeelAppBadgeNSEOutcomeUnchanged;
    }
    if (alreadySeen) {
        if (applyBadge != nil) {
            applyBadge(model.current);
        }
        return KeelAppBadgeNSEOutcomeUnchanged;
    }
    if (model.current >= kKeelBadgeMaxSafeInteger) {
        return KeelAppBadgeNSEOutcomeFailClosed;
    }
    model.current += 1;
    NSMutableArray<NSString *> *seen = [model.seenMid mutableCopy];
    [seen addObject:mid];
    if (seen.count > kKeelBadgeMaxSeen) {
        [seen removeObjectsInRange:NSMakeRange(0, seen.count - kKeelBadgeMaxSeen)];
    }
    model.seenMid = [seen copy];
    if (!KeelBadgeWriteLedgerLocked(dirPath, model, faults)) {
        return KeelAppBadgeNSEOutcomeFailClosed;
    }
    if (applyBadge != nil) {
        applyBadge(model.current);
    }
    return KeelAppBadgeNSEOutcomeIncremented;
}

static BOOL KeelBadgeArmLocked(NSString *dirPath, uint64_t generation, NSUInteger faults) {
    if (generation == 0) {
        atomic_store(&gKeelBadgeArmedGeneration, 0);
        return NO;
    }
    if (KeelBadgeMarkersBlockLocked(dirPath, faults)) {
        atomic_store(&gKeelBadgeArmedGeneration, 0);
        return NO;
    }
    if (generation != atomic_load(&gKeelBadgeAuthorityGeneration)) {
        // A rejected arm must not leave an older generation armed.
        atomic_store(&gKeelBadgeArmedGeneration, 0);
        return NO;
    }
    atomic_store(&gKeelBadgeArmedGeneration, generation);
    return YES;
}

static BOOL KeelBadgeReadCurrentLocked(NSString *dirPath, NSUInteger faults, uint64_t *outCurrent) {
    if (KeelBadgeMarkersBlockLocked(dirPath, faults)) {
        return NO;
    }
    KeelBadgeLedgerModel *model = KeelBadgeReadLedgerLocked(dirPath, faults);
    if (model == nil) {
        return NO;
    }
    if (outCurrent != NULL) {
        *outCurrent = model.current;
    }
    return YES;
}

static BOOL KeelBadgeSetSharedPendingLocked(NSString *dirPath, bool present, NSUInteger faults) {
    if (present) {
        return KeelBadgeWriteMarkerLocked(dirPath, kKeelBadgePendingFileName, @"pending", faults,
                                          KeelAppBadgeFaultWriteSharedPending);
    }
    KeelBadgeLedgerModel *model = KeelBadgeReadLedgerLocked(dirPath, faults);
    if (model == nil) {
        return NO;
    }
    if (model.active || model.current != 0 || model.lastAuthorityAt != 0 || model.seenMid.count != 0) {
        return NO;
    }
    return KeelBadgeRemoveFile(KeelBadgePath(dirPath, kKeelBadgePendingFileName), dirPath, faults,
                               KeelAppBadgeFaultRemoveSharedPending);
}

static NSUInteger KeelBadgeCurrentFaults(void) {
    return atomic_load(&gKeelBadgeTestFaults);
}

KeelAppBadgeNSEOutcome keel_app_badge_process_notification_mid(NSString *mid,
                                                               KeelAppBadgeApplyBlock applyBadge) {
    if (!KeelBadgeIsCanonicalMid(mid)) {
        return KeelAppBadgeNSEOutcomeFailClosed;
    }
    NSString *midCopy = [(NSString *)mid copy];
    NSLock *processLock = KeelBadgeProcessLock();
    [processLock lock];
    NSUInteger faults = KeelBadgeCurrentFaults();
    NSString *dirPath = KeelBadgeAppGroupContainerPath();
    KeelAppBadgeNSEOutcome outcome = KeelAppBadgeNSEOutcomeFailClosed;
    if (dirPath != nil) {
        int lockFD = KeelBadgeAcquireFileLock(dirPath, faults);
        if (lockFD >= 0) {
            KeelBadgeCleanupStaleTempsLocked(dirPath);
            outcome = KeelBadgeProcessNotificationLocked(dirPath, midCopy, faults, applyBadge);
            KeelBadgeReleaseFileLock(lockFD);
        }
    }
    [processLock unlock];
    return outcome;
}

bool keel_app_badge_calibrate_and_apply(int64_t count, uint64_t generation, KeelAppBadgeApplyBlock applyBadge) {
    NSLock *processLock = KeelBadgeProcessLock();
    [processLock lock];
    NSUInteger faults = KeelBadgeCurrentFaults();
    NSString *dirPath = KeelBadgeAppGroupContainerPath();
    BOOL result = NO;
    if (dirPath != nil) {
        int lockFD = KeelBadgeAcquireFileLock(dirPath, faults);
        if (lockFD >= 0) {
            KeelBadgeCleanupStaleTempsLocked(dirPath);
            result = KeelBadgeCalibrateLocked(dirPath, count, generation, faults, applyBadge);
            KeelBadgeReleaseFileLock(lockFD);
        }
    }
    [processLock unlock];
    return result;
}

bool keel_app_badge_calibrate(int64_t count, uint64_t generation) {
    return keel_app_badge_calibrate_and_apply(count, generation, nil);
}

bool keel_app_badge_mark_inactive(void) {
    NSLock *processLock = KeelBadgeProcessLock();
    [processLock lock];
    NSUInteger faults = KeelBadgeCurrentFaults();
    NSString *dirPath = KeelBadgeAppGroupContainerPath();
    BOOL result = NO;
    if (dirPath != nil) {
        int lockFD = KeelBadgeAcquireFileLock(dirPath, faults);
        if (lockFD >= 0) {
            KeelBadgeCleanupStaleTempsLocked(dirPath);
            result = KeelBadgeMarkInactiveLocked(dirPath, faults);
            KeelBadgeReleaseFileLock(lockFD);
        }
    }
    [processLock unlock];
    return result;
}

bool keel_app_badge_read_current(uint64_t *outCurrent) {
    NSLock *processLock = KeelBadgeProcessLock();
    [processLock lock];
    NSUInteger faults = KeelBadgeCurrentFaults();
    NSString *dirPath = KeelBadgeAppGroupContainerPath();
    BOOL result = NO;
    if (dirPath != nil) {
        int lockFD = KeelBadgeAcquireFileLock(dirPath, faults);
        if (lockFD >= 0) {
            KeelBadgeCleanupStaleTempsLocked(dirPath);
            result = KeelBadgeReadCurrentLocked(dirPath, faults, outCurrent);
            KeelBadgeReleaseFileLock(lockFD);
        }
    }
    [processLock unlock];
    return result;
}

bool keel_app_badge_has_blocking_markers(void) {
    NSLock *processLock = KeelBadgeProcessLock();
    [processLock lock];
    NSUInteger faults = KeelBadgeCurrentFaults();
    NSString *dirPath = KeelBadgeAppGroupContainerPath();
    BOOL result = YES;
    if (dirPath != nil) {
        int lockFD = KeelBadgeAcquireFileLock(dirPath, faults);
        if (lockFD >= 0) {
            result = KeelBadgeMarkersBlockLocked(dirPath, faults);
            KeelBadgeReleaseFileLock(lockFD);
        }
    }
    [processLock unlock];
    return result;
}

bool keel_app_badge_ledger_reset_for_lifecycle(void) {
    NSLock *processLock = KeelBadgeProcessLock();
    [processLock lock];
    NSUInteger faults = KeelBadgeCurrentFaults();
    NSString *dirPath = KeelBadgeAppGroupContainerPath();
    BOOL result = NO;
    if (dirPath != nil) {
        int lockFD = KeelBadgeAcquireFileLock(dirPath, faults);
        if (lockFD >= 0) {
            KeelBadgeCleanupStaleTempsLocked(dirPath);
            result = KeelBadgeResetLocked(dirPath, faults, YES);
            KeelBadgeReleaseFileLock(lockFD);
        }
    }
    [processLock unlock];
    return result;
}

bool keel_app_badge_ledger_begin_account_delete(void) {
    NSLock *processLock = KeelBadgeProcessLock();
    [processLock lock];
    NSUInteger faults = KeelBadgeCurrentFaults();
    NSString *dirPath = KeelBadgeAppGroupContainerPath();
    BOOL result = NO;
    if (dirPath != nil) {
        int lockFD = KeelBadgeAcquireFileLock(dirPath, faults);
        if (lockFD >= 0) {
            KeelBadgeCleanupStaleTempsLocked(dirPath);
            result = KeelBadgeBeginAccountDeleteLocked(dirPath, faults);
            KeelBadgeReleaseFileLock(lockFD);
        }
    }
    [processLock unlock];
    return result;
}

void keel_app_badge_write_tombstone_and_bump(void) {
    NSLock *processLock = KeelBadgeProcessLock();
    [processLock lock];
    NSUInteger faults = KeelBadgeCurrentFaults();
    NSString *dirPath = KeelBadgeAppGroupContainerPath();
    if (dirPath != nil) {
        int lockFD = KeelBadgeAcquireFileLock(dirPath, faults);
        if (lockFD >= 0) {
            KeelBadgeCleanupStaleTempsLocked(dirPath);
            KeelBadgeWriteTombstoneAndBumpLocked(dirPath, faults);
            KeelBadgeReleaseFileLock(lockFD);
        }
    }
    [processLock unlock];
}

bool keel_app_badge_set_shared_pending(bool present) {
    NSLock *processLock = KeelBadgeProcessLock();
    [processLock lock];
    NSUInteger faults = KeelBadgeCurrentFaults();
    NSString *dirPath = KeelBadgeAppGroupContainerPath();
    BOOL result = NO;
    if (dirPath != nil) {
        int lockFD = KeelBadgeAcquireFileLock(dirPath, faults);
        if (lockFD >= 0) {
            KeelBadgeCleanupStaleTempsLocked(dirPath);
            result = KeelBadgeSetSharedPendingLocked(dirPath, present, faults);
            KeelBadgeReleaseFileLock(lockFD);
        }
    }
    [processLock unlock];
    return result;
}

bool keel_app_badge_cleanup_orphans(void) {
    NSLock *processLock = KeelBadgeProcessLock();
    [processLock lock];
    NSUInteger faults = KeelBadgeCurrentFaults();
    NSString *dirPath = KeelBadgeAppGroupContainerPath();
    BOOL result = NO;
    if (dirPath != nil) {
        int lockFD = KeelBadgeAcquireFileLock(dirPath, faults);
        if (lockFD >= 0) {
            KeelBadgeCleanupStaleTempsLocked(dirPath);
            result = KeelBadgeCleanupOrphansLocked(dirPath, faults);
            KeelBadgeReleaseFileLock(lockFD);
        }
    }
    [processLock unlock];
    return result;
}

uint64_t keel_app_badge_current_generation(void) {
    uint64_t generation = atomic_load(&gKeelBadgeAuthorityGeneration);
    return generation == 0 ? 1 : generation;
}

uint64_t keel_app_badge_armed_generation(void) {
    return atomic_load(&gKeelBadgeArmedGeneration);
}

bool keel_app_badge_arm_calibration(uint64_t generation) {
    NSLock *processLock = KeelBadgeProcessLock();
    [processLock lock];
    NSUInteger faults = KeelBadgeCurrentFaults();
    NSString *dirPath = KeelBadgeAppGroupContainerPath();
    BOOL result = NO;
    if (dirPath != nil) {
        int lockFD = KeelBadgeAcquireFileLock(dirPath, faults);
        if (lockFD >= 0) {
            KeelBadgeCleanupStaleTempsLocked(dirPath);
            result = KeelBadgeArmLocked(dirPath, generation, faults);
            KeelBadgeReleaseFileLock(lockFD);
        }
    }
    [processLock unlock];
    return result;
}

void keel_app_badge_set_test_faults(NSUInteger faults) {
    atomic_store(&gKeelBadgeTestFaults, faults);
}

NSUInteger keel_app_badge_test_faults(void) {
    return KeelBadgeCurrentFaults();
}
