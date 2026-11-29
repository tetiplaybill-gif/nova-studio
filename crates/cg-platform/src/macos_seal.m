// The user's default file-based Keychain works for a locally signed Mac app.
// Only ciphertext goes into the settings file. The long-lived key has a single
// item, including after rotations and failed settings writes.
#import <Foundation/Foundation.h>
#import <Security/Security.h>

static const char service[] = "cc.cdkai.nova.guard.feishu";
static const char account[] = "notification-settings-key-v1";
static SecKeyAlgorithm algorithm(void) {
    return kSecKeyAlgorithmECIESEncryptionCofactorVariableIVX963SHA256AESGCM;
}

static OSStatus loadKey(SecKeychainRef chain, BOOL create, SecKeyRef *out) {
    UInt32 size = 0;
    void *value = NULL;
    OSStatus status = SecKeychainFindGenericPassword(chain, sizeof(service)-1, service,
        sizeof(account)-1, account, &size, &value, NULL);
    NSDictionary *attrs = @{(__bridge id)kSecAttrKeyType:(__bridge id)kSecAttrKeyTypeECSECPrimeRandom,
        (__bridge id)kSecAttrKeySizeInBits:@256};
    if (status == errSecSuccess) {
        NSDictionary *privateAttrs = @{(__bridge id)kSecAttrKeyType:(__bridge id)kSecAttrKeyTypeECSECPrimeRandom,
            (__bridge id)kSecAttrKeyClass:(__bridge id)kSecAttrKeyClassPrivate};
        NSData *bytes = [NSData dataWithBytes:value length:size];
        SecKeychainItemFreeContent(NULL, value);
        *out = SecKeyCreateWithData((__bridge CFDataRef)bytes, (__bridge CFDictionaryRef)privateAttrs, NULL);
        return *out ? errSecSuccess : errSecDecode;
    }
    if (status != errSecItemNotFound || !create) return status;
    SecKeyRef key = SecKeyCreateRandomKey((__bridge CFDictionaryRef)attrs, NULL);
    if (!key) return errSecNotAvailable;
    CFDataRef raw = SecKeyCopyExternalRepresentation(key, NULL);
    if (!raw) { CFRelease(key); return errSecNotAvailable; }
    status = SecKeychainAddGenericPassword(chain, sizeof(service)-1, service, sizeof(account)-1, account,
        (UInt32)CFDataGetLength(raw), CFDataGetBytePtr(raw), NULL);
    CFRelease(raw);
    if (status == errSecSuccess) { *out = key; return status; }
    CFRelease(key);
    return status == errSecDuplicateItem ? loadKey(chain, NO, out) : status;
}

// Passing a keychain explicitly lets the tests exercise the same Apple APIs
// against a temporary keychain. The application always supplies NULL.
int32_t nova_mac_seal(SecKeychainRef chain, SecKeyRef suppliedKey, bool encrypt, const uint8_t *input,
                      size_t len, uint8_t *output, size_t capacity, size_t *written) {
    @autoreleasepool {
        SecKeychainRef local = NULL;
        if (!chain && !suppliedKey) {
            OSStatus s = SecKeychainCopyDefault(&local);
            if (s) return s;
            chain = local;
        }
        SecKeyRef privateKey = NULL;
        OSStatus s = errSecSuccess;
        if (suppliedKey) privateKey = (SecKeyRef)CFRetain(suppliedKey);
        else s = loadKey(chain, encrypt, &privateKey);
        if (local) CFRelease(local);
        if (s) return s;
        NSData *bytes = [NSData dataWithBytes:input length:len];
        CFDataRef result = NULL;
        if (encrypt) {
            SecKeyRef pub = SecKeyCopyPublicKey(privateKey);
            if (pub) {
                result = SecKeyCreateEncryptedData(pub, algorithm(), (__bridge CFDataRef)bytes, NULL);
                CFRelease(pub);
            }
        } else {
            result = SecKeyCreateDecryptedData(privateKey, algorithm(), (__bridge CFDataRef)bytes, NULL);
        }
        CFRelease(privateKey);
        if (!result) return errSecDecode;
        size_t n = (size_t)CFDataGetLength(result);
        if (n <= capacity) {
            if (n) memcpy(output, CFDataGetBytePtr(result), n);
            *written = n;
        }
        CFRelease(result);
        return n <= capacity ? errSecSuccess : errSecBufferTooSmall;
    }
}

// A volatile session key allows exercising the normal notification queue in tests
// without adding an item to the login Keychain.
SecKeyRef nova_mac_ephemeral_key(void) {
    @autoreleasepool {
        NSDictionary *attrs = @{(__bridge id)kSecAttrKeyType:(__bridge id)kSecAttrKeyTypeECSECPrimeRandom,
            (__bridge id)kSecAttrKeySizeInBits:@256};
        return SecKeyCreateRandomKey((__bridge CFDictionaryRef)attrs, NULL);
    }
}
