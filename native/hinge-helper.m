// DuoBridge in-guest helper for the iPhone Duo: hinge angle and device orientation.
// Runs inside an iOS Simulator via `xcrun simctl spawn`.
//
// The hinge part is adapted from artemnovichkov/hinge (MIT, Copyright (c) 2026 Artem Novichkov);
// see THIRD_PARTY_NOTICES.md. The event layout was first documented there and in skarol/duoctl.
// The orientation part is DuoBridge's own (found in the guest's locationd, 2026-11-05).
//
// UNDOCUMENTED APIS (see docs/undocumented-apis.md):
//   - IOHIDEventCreateVendorDefinedEvent / IOHIDEventSystemClientCreateWithType /
//     IOHIDEventSystemClientDispatchEvent / IOCFSerialize: private IOKit HID symbols.
//   - Vendor event page 0xFF61 usage 0x5B with the payloads Device Hub's Duo controls send:
//     source "hinge-slider-control" (type "range", degrees) and "orientation-picker-control"
//     (type "enum", "portrait" / "landscape-left" / "landscape-right"). The guest's locationd
//     (CoreMotion's CMDeviceStateRelayManager) turns them into the Duo's device state.
//   - CMAngleManager / CMAngle: private CoreMotion classes (the source UIKit's UIHinge reads).
//   - CMDeviceStateManager / CMDeviceStateEvent -propertyA: private CoreMotion classes; propertyA
//     is the device orientation the relay took, numbered like UIDeviceOrientation.
//   - +[FBSOrientationObserver activeInterfaceOrientation]: private FrontBoardServices; the
//     interface orientation SpringBoard applied on the active panel (UIInterfaceOrientation).
//
//   duobridge-hinge get                       -> {"ok":true,"angle":<deg>}
//   duobridge-hinge set <degrees> <timeout-s> [sweep-s]
//       -> {"ok":true,"angle":<reported deg>,"events":<n>} once CoreMotion reports the target:
//       0 and 180 within 0.01 deg, other angles within 0.05 deg. When the angle settles anywhere
//       else, or hasn't moved a second after an event, it sends again: the same value for 0 and
//       180 (a dropped event), otherwise the target nudged 0.001 deg inward, because from iOS
//       27.2 the first move of a gesture stops about 5% short and the same value again is
//       ignored (see docs/undocumented-apis.md).
//       With sweep-s > 0 it moves from the current angle to the target in 60 Hz steps, like
//       dragging Device Hub's slider (an animated fold; DuoBridge doesn't use it yet).
//   duobridge-hinge orientation
//       -> {"ok":true,"orientation":"<device>","interface":"<interface>"}
//   duobridge-hinge rotate <portrait|landscape-left|landscape-right> <timeout-s>
//       -> {"ok":true,"target":..,"orientation":..,"interface":..} once CoreMotion reports the
//       target device orientation. The interface may still be animating; callers poll
//       `orientation` until it settles.

#import <Foundation/Foundation.h>

#include <dlfcn.h>
#include <mach/mach_time.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

typedef struct __IOHIDEvent *IOHIDEventRef;
typedef struct __IOHIDEventSystemClient *IOHIDEventSystemClientRef;

extern IOHIDEventRef IOHIDEventCreateVendorDefinedEvent(CFAllocatorRef allocator, uint64_t timeStamp,
    uint32_t usagePage, uint32_t usage, uint32_t version, const uint8_t *data, CFIndex length, uint32_t options);
extern IOHIDEventSystemClientRef IOHIDEventSystemClientCreateWithType(CFAllocatorRef allocator, int type,
    CFDictionaryRef properties);
extern void IOHIDEventSystemClientDispatchEvent(IOHIDEventSystemClientRef client, IOHIDEventRef event);
extern CFDataRef IOCFSerialize(CFTypeRef object, CFOptionFlags options);

enum { kUsagePage = 0xFF61, kUsage = 0x5B, kClientTypeSimple = 4, kSerializeBinary = 1 };

static const double kEndTolerance = 0.01;  // 0 and 180 read back exactly
static const double kMidTolerance = 0.05;  // other angles, once a nudged event has landed
static const double kNudge = 0.001;        // how far inside the target a resent event goes
static const double kJudgeAfter = 0.4;     // seconds after an event before judging where it went
static const double kSettledFor = 0.3;     // seconds without a change that count as settled
static const double kUnansweredAfter = 1.0;  // seconds without any change before an event counts as lost

@interface CMAngle : NSObject
- (float)angleDegrees;
@end

@interface CMAngleManager : NSObject
+ (BOOL)isAvailable;
- (void)startAngleUpdatesToQueue:(NSOperationQueue *)queue handler:(void (^)(CMAngle *angle))handler;
- (void)stopAngleUpdates;
@end

@interface CMDeviceStateEvent : NSObject
- (long long)propertyA;
@end

@interface CMDeviceStateManager : NSObject
+ (BOOL)isAvailable;
- (void)startUpdatesToQueue:(NSOperationQueue *)queue withHandler:(void (^)(CMDeviceStateEvent *event, NSError *error))handler;
- (void)stopUpdates;
@end

@interface FBSOrientationObserver : NSObject
+ (long long)activeInterfaceOrientation;
@end

// CMDeviceStateEvent.propertyA, numbered like UIDeviceOrientation (0 = ambiguous). Observed on
// iOS 27.1: portrait 1, landscape-left 3, landscape-right 4, faceup 5. Device Hub's picker (and
// the relay) has no upside-down portrait.
static const char *const kDeviceOrientations[] = {
    "ambiguous", "portrait", "portrait-upside-down", "landscape-left", "landscape-right", "face-up", "face-down",
};
// UIInterfaceOrientation (0 = unknown).
static const char *const kInterfaceOrientations[] = {
    "unknown", "portrait", "portrait-upside-down", "landscape-left", "landscape-right",
};
// What the relay accepts, and the propertyA it produces.
static const struct { const char *name; long long value; } kRotateTargets[] = {
    {"portrait", 1}, {"landscape-left", 3}, {"landscape-right", 4},
};

static int fail(const char *message) {
    printf("{\"ok\":false,\"error\":\"%s\"}\n", message);
    return 1;
}

static bool send_control(NSString *source, NSString *type, id value) {
    IOHIDEventSystemClientRef client = IOHIDEventSystemClientCreateWithType(NULL, kClientTypeSimple, NULL);
    if (!client) return false;
    NSDictionary *payload = @{
        @"provider" : @"com.apple.Virtualization.VirtualMachines",
        @"source" : source,
        @"type" : type,
        @"value" : value,
    };
    CFDataRef data = IOCFSerialize((__bridge CFTypeRef)payload, kSerializeBinary);
    bool sent = false;
    if (data) {
        IOHIDEventRef event = IOHIDEventCreateVendorDefinedEvent(NULL, mach_absolute_time(), kUsagePage, kUsage, 0,
            CFDataGetBytePtr(data), CFDataGetLength(data), 0);
        if (event) {
            IOHIDEventSystemClientDispatchEvent(client, event);
            CFRelease(event);
            sent = true;
        }
        CFRelease(data);
    }
    usleep(20000);  // let the event leave before the client goes away
    CFRelease(client);
    return sent;
}

static bool send_angle(double degrees) {
    return send_control(@"hinge-slider-control", @"range", @(degrees));
}

static bool send_orientation(const char *name) {
    return send_control(@"orientation-picker-control", @"enum", [NSString stringWithUTF8String:name]);
}

static const char *device_orientation_name(long long value) {
    return value >= 0 && value < (long long)(sizeof kDeviceOrientations / sizeof *kDeviceOrientations)
        ? kDeviceOrientations[value] : "unknown";
}

static const char *interface_orientation_name(void) {
    Class observer = NSClassFromString(@"FBSOrientationObserver");
    if (!observer) return "unknown";
    long long value = [observer activeInterfaceOrientation];
    return value >= 0 && value < (long long)(sizeof kInterfaceOrientations / sizeof *kInterfaceOrientations)
        ? kInterfaceOrientations[value] : "unknown";
}

// Starts CoreMotion device-state updates, optionally sends a target orientation, and waits
// until the reported orientation matches it (or, without a target, until the first update).
// Returns the last reported propertyA in *last (-1 when none arrived).
static int observe_orientation(const char *target, long long targetValue, double timeout, long long *last) {
    dlopen("/System/Library/PrivateFrameworks/FrontBoardServices.framework/FrontBoardServices", RTLD_NOW);
    Class managerClass = NSClassFromString(@"CMDeviceStateManager");
    if (!managerClass || ![managerClass isAvailable]) return fail("no device state: CMDeviceStateManager unavailable");

    id manager = [[managerClass alloc] init];
    __block long long latest = -1;
    __block bool accepted = false;
    // Updates arrive on the main queue, which the run loop below services: no other thread
    // touches these variables.
    [manager startUpdatesToQueue:[NSOperationQueue mainQueue]
                     withHandler:^(CMDeviceStateEvent *event, NSError *error) {
                         if (!event) return;
                         latest = [event propertyA];
                         if (!target || latest == targetValue) accepted = true;
                     }];
    if (target && !send_orientation(target)) {
        [manager stopUpdates];
        return fail("could not create or dispatch the HID event");
    }
    // Resend every second until CoreMotion reports it, as for the hinge.
    CFAbsoluteTime deadline = CFAbsoluteTimeGetCurrent() + timeout;
    CFAbsoluteTime nextResend = CFAbsoluteTimeGetCurrent() + 1.0;
    while (!accepted && CFAbsoluteTimeGetCurrent() < deadline) {
        CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.05, false);
        if (target && !accepted && CFAbsoluteTimeGetCurrent() >= nextResend) {
            send_orientation(target);
            nextResend += 1.0;
        }
    }
    [manager stopUpdates];
    // BackBoard's device orientation (UIDevice.orientation, `devicectl device orientation get`)
    // trails the relay by one event on iOS 27.1, so send the target once more to bring it level.
    if (accepted && target) send_orientation(target);
    *last = latest;
    return accepted ? 0 : 2;
}

// Starts CoreMotion angle updates, optionally sends a target, and waits until an update is
// accepted. Returns the last reported angle in *last (NAN when none arrived) and the number of
// events sent in *events.
static int observe(double target, bool sendTarget, double sweepSeconds, double timeout, double *last, int *events) {
    Class managerClass = NSClassFromString(@"CMAngleManager");
    if (!managerClass || ![managerClass isAvailable]) return fail("no hinge: CMAngleManager unavailable");

    const bool isEnd = target == 0 || target == 180;
    const double tolerance = isEnd ? kEndTolerance : kMidTolerance;
    id manager = [[managerClass alloc] init];
    __block double latest = NAN;
    __block CFAbsoluteTime changedAt = 0;  // when the angle last changed
    __block bool moved = false;            // whether it changed since the last event was sent
    __block bool accepted = false;
    // Updates arrive on the main queue, which the run loops below service: no other thread
    // touches these variables.
    [manager startAngleUpdatesToQueue:[NSOperationQueue mainQueue]
                              handler:^(CMAngle *angle) {
                                  double degrees = [angle angleDegrees];
                                  if (!isnan(latest) && fabs(degrees - latest) >= 0.01) {
                                      changedAt = CFAbsoluteTimeGetCurrent();
                                      moved = true;
                                  }
                                  latest = degrees;
                                  if (!sendTarget || fabs(degrees - target) <= tolerance) accepted = true;
                              }];
    if (sendTarget && sweepSeconds > 0) {
        // Wait for the first update so the sweep starts from where the hinge is now.
        CFAbsoluteTime firstDeadline = CFAbsoluteTimeGetCurrent() + 2.0;
        while (isnan(latest) && CFAbsoluteTimeGetCurrent() < firstDeadline) {
            CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.05, false);
        }
        double from = isnan(latest) ? target : latest;
        int steps = (int)fmax(1, round(sweepSeconds * 60));
        for (int i = 1; i < steps; i++) {
            send_angle(from + (target - from) * i / steps);
            usleep((useconds_t)(sweepSeconds * 1e6 / steps));
        }
    }
    *events = 0;
    if (sendTarget) {
        if (!send_angle(target)) {
            [manager stopAngleUpdates];
            return fail("could not create or dispatch the HID event");
        }
        *events = 1;
    }
    // Send again once the angle has moved and settled off target, or hasn't moved at all for a
    // second (the event was lost; one still in flight under load gets that long to land). Some
    // events sent from the host were dropped on iOS 27.1; from iOS 27.2 the first move of a
    // gesture stops about 5% short and repeating a value does nothing, so in-between targets go
    // out nudged inward.
    CFAbsoluteTime deadline = CFAbsoluteTimeGetCurrent() + timeout;
    CFAbsoluteTime sentAt = CFAbsoluteTimeGetCurrent();
    moved = false;
    while (!accepted && CFAbsoluteTimeGetCurrent() < deadline) {
        CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.05, false);
        CFAbsoluteTime now = CFAbsoluteTimeGetCurrent();
        bool settledOff = moved && now - sentAt >= kJudgeAfter && now - changedAt >= kSettledFor;
        bool unanswered = !moved && now - sentAt >= kUnansweredAfter;
        if (sendTarget && !accepted && (settledOff || unanswered)) {
            double value = isEnd ? target : target + (target <= 90 ? 1 : -1) * kNudge * *events;
            send_angle(value);
            *events += 1;
            sentAt = CFAbsoluteTimeGetCurrent();
            moved = false;
        }
    }
    [manager stopAngleUpdates];
    *last = latest;
    return accepted ? 0 : 2;
}

int main(int argc, char **argv) {
    @autoreleasepool {
        double last = NAN;
        int events = 0;
        if (argc == 2 && strcmp(argv[1], "get") == 0) {
            int rc = observe(0, false, 0, 2.0, &last, &events);
            if (rc == 1) return 1;
            if (rc == 2) return fail("timed out reading the hinge angle");
            printf("{\"ok\":true,\"angle\":%.3f}\n", last);
            return 0;
        }
        if ((argc == 4 || argc == 5) && strcmp(argv[1], "set") == 0) {
            double target = fmin(fmax(atof(argv[2]), 0), 180);
            double sweep = argc == 5 ? fmax(atof(argv[4]), 0) : 0;
            int rc = observe(target, true, sweep, fmax(atof(argv[3]), 0.1), &last, &events);
            if (rc == 1) return 1;
            if (rc == 2) {
                printf("{\"ok\":false,\"error\":\"angle did not reach target\",\"target\":%.3f,\"angle\":%s,\"events\":%d}\n",
                    target, isnan(last) ? "null" : [[NSString stringWithFormat:@"%.3f", last] UTF8String], events);
                return 2;
            }
            printf("{\"ok\":true,\"target\":%.3f,\"angle\":%.3f,\"events\":%d}\n", target, last, events);
            return 0;
        }
        if (argc == 2 && strcmp(argv[1], "orientation") == 0) {
            long long value = -1;
            int rc = observe_orientation(NULL, 0, 2.0, &value);
            if (rc == 1) return 1;
            if (rc == 2) return fail("timed out reading the device orientation");
            printf("{\"ok\":true,\"orientation\":\"%s\",\"interface\":\"%s\"}\n", device_orientation_name(value),
                interface_orientation_name());
            return 0;
        }
        if (argc == 4 && strcmp(argv[1], "rotate") == 0) {
            long long targetValue = -1;
            for (size_t i = 0; i < sizeof kRotateTargets / sizeof *kRotateTargets; i++) {
                if (strcmp(argv[2], kRotateTargets[i].name) == 0) targetValue = kRotateTargets[i].value;
            }
            if (targetValue < 0) return fail("orientation must be portrait, landscape-left or landscape-right");
            long long value = -1;
            int rc = observe_orientation(argv[2], targetValue, fmax(atof(argv[3]), 0.1), &value);
            if (rc == 1) return 1;
            if (rc == 2) {
                printf("{\"ok\":false,\"error\":\"orientation did not reach target\",\"target\":\"%s\",\"orientation\":%s}\n",
                    argv[2], value < 0 ? "null" : [[NSString stringWithFormat:@"\"%s\"", device_orientation_name(value)] UTF8String]);
                return 2;
            }
            printf("{\"ok\":true,\"target\":\"%s\",\"orientation\":\"%s\",\"interface\":\"%s\"}\n", argv[2],
                device_orientation_name(value), interface_orientation_name());
            return 0;
        }
        fprintf(stderr, "usage: duobridge-hinge get | set <degrees> <timeout-seconds> [sweep-seconds] | orientation"
                        " | rotate <portrait|landscape-left|landscape-right> <timeout-seconds>\n");
        return 64;
    }
}
