// SPDX-License-Identifier: GPL-3.0-or-later
package org.libredi.as2gateway;

import java.io.InputStream;
import java.security.KeyStore;
import org.openas2.OpenAS2Exception;
import org.openas2.WrappedException;
import org.openas2.cert.PKCS12CertificateFactory;
import org.openas2.util.AS2Util;

/**
 * The certificates, replaced all at once. OpenAS2 empties the keystore in use and fills it again, and a
 * message signed, checked or decrypted in between finds no certificate: its partner gets a negative
 * receipt because another partner was added. Here the new keystore is read aside, then takes the place of
 * the one in use; when it cannot be read, that one stays.
 */
public class Certificates extends PKCS12CertificateFactory {
    private volatile KeyStore inUse;

    @Override
    public KeyStore getKeyStore() {
        return inUse;
    }

    @Override
    public void setKeyStore(KeyStore keyStore) {
        inUse = keyStore;
    }

    @Override
    public void load(InputStream in, char[] password) throws OpenAS2Exception {
        try {
            KeyStore read = AS2Util.getCryptoHelper().getKeyStore();
            read.load(in, password);
            inUse = read;
        } catch (Exception e) { // OpenAS2 declares no less
            throw new WrappedException(e);
        }
    }
}
