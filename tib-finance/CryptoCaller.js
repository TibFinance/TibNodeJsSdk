/**
 * API TIB FINANCE SDK
 *
 * NOTE:
 * You must change the serverURL attribute value to the Production URL
 * if you want to use the SDK in PROD.
 *
 */

const crypto = require("crypto");
const SecurityMin = require("./security.min.cjs");
const axios = require("axios");
const system = SecurityMin.System;
const security = SecurityMin.System.Security;

// Size of the RSA key pair made for each call; it protects the server's half of the
// symmetric key. At 1024 bits the XML text, after the 16-byte client half, fits in one
// block of the server's RSA-3072 key (259 of 373 bytes).
const CLIENT_RSA_KEY_SIZE = 1024;


class CryptoCaller {

  static initialize(serverURL) {
    this.serverURL = serverURL;
  }

  /**
   * Get the TIB FINANCE server public key
   *
   * @returns
   */
  static getPublicKey() {

    return axios.post(this.serverURL + "/data/GetPublicKey", null, { timeout: 120000 });
  }

  /**
   * Encrypt a key
   * @param {*} getPublicKeyResult
   * @returns
   */
  static cryptKeys(getPublicKeyResult) {
    var returnData,
      remotePublicRsaProvider,
      localPublicKeyXml,
      mergedPublicKeyAndSymetricKeyArray,
      encryptedLocalPublicKeyAndClientSymetricKeyXml;

    returnData = {
      serverPublicKey: getPublicKeyResult.PublicKeyXmlString, //Public key content
      callNode: getPublicKeyResult.NodeAnswered, //For call affinity
      publicKeyToken: getPublicKeyResult.KeyToken, //Public Key Token ID
      rsaProvider: CryptoCaller.createClientRsaProvider(), //A new asymmetric key pair, with which the server encrypts its half of the symmetric key
      symetricKeyClientPart: CryptoCaller.randomArray(16, 255), //Half of the symetric key (CLIENT).
    };
    //Create the rsa provider from the server side received key
    remotePublicRsaProvider =
      new security.Cryptography.RSACryptoServiceProvider();
    remotePublicRsaProvider.FromXmlString(returnData.serverPublicKey);

    //Encrypt both key
    var localPublicKeyUtf8Array = system.Text.Encoding.UTF8.GetBytes(
      returnData.rsaProvider.ToXmlString(false)
    );
    mergedPublicKeyAndSymetricKeyArray =
      returnData.symetricKeyClientPart.concat(localPublicKeyUtf8Array);

    encryptedLocalPublicKeyAndClientSymetricKeyXml =
      remotePublicRsaProvider.Encrypt(
        mergedPublicKeyAndSymetricKeyArray,
        false
      );

    returnData.cryptedPublicKeyAndClientSymetricBase64 =
      system.Convert.ToBase64String(
        encryptedLocalPublicKeyAndClientSymetricKeyXml
      );

    return returnData;
  }

  /**
   * Exchange keys between the application and the TIB FINANCE server
   *
   * @param {*} data
   * @returns
   */
  static performKeyExchange(data) {

    //Prepare the crypted key data to be transmited to the server.
    //Must provide the node received for service affinity and the related key Token to allow the service to use the right private key.
    var keyExchangeData = {
      CallNode: data.callNode,
      KeyToken: data.publicKeyToken,
      AsymetricClientPublicKeyAndClientSymetricXmlBase64:
        data.cryptedPublicKeyAndClientSymetricBase64,
    };

    return new Promise(function (resolve, reject) {
      axios.post(CryptoCaller.serverURL + "/data/ExecuteKeyExchange", {
          key: keyExchangeData,
        }, { timeout: 120000 })
        .then((res) => {
          resolve(
            {
                callNode: data.callNode,
                keyToken: res.data.FullSymetricKeyToken,
                key: data.symetricKeyClientPart.concat(
                  data.rsaProvider.Decrypt(
                    system.Convert.FromBase64String( res.data.SymetricHostHalfKey)
                  )
                ),
                iv: CryptoCaller.randomArray(16, 255),
              }
          )
        })
        .catch(reject);
    });
  }

  /**
   * Execute a call to the TIB FINANCE API
   *
   * @param {*} url - The method name to call on TIB FINANCE (e.g., '/Data/ListCustomers')
   * @param {*} cryptedData - The encrypted data to send to TIB FINANCE
   * @returns
   */
  static performTheCall(url, cryptedData) {
    var data = {
      CallNode: cryptedData.callNode,
      KeyToken: cryptedData.keyToken,
      Base64IV: cryptedData.ivBase64,
      Base64CryptedData: cryptedData.data,
    };

    return new Promise(function (resolve, reject) {
      axios.post(CryptoCaller.serverURL + url, { data: data }, { timeout: 120000 })
      .then( res => {
        resolve({
          cryptedData: res.data.CryptedBase64Data,
          iv: res.data.IV,
        })
      })
      .catch(reject);
    });
  }

  //Tools
  static randomArray(length, max) {
    return Array.from(crypto.randomBytes(length));
  }

  /**
   * Create the client RSA key pair with Node's crypto module and load it into the
   * security library, which decrypts the server's half of the symmetric key with it.
   * Where Node cannot make the key, the security library makes it itself.
   *
   * @returns An RSACryptoServiceProvider holding the new key pair
   */
  static createClientRsaProvider() {
    var der;
    try {
      der = crypto.generateKeyPairSync("rsa", {
        modulusLength: CLIENT_RSA_KEY_SIZE,
        publicExponent: 0x10001,
        privateKeyEncoding: { type: "pkcs1", format: "der" },
      }).privateKey;
    } catch (error) {
      // The library's key comes from the same secure random source, but takes about
      // half a second to make in JavaScript at 1024 bits.
      return new security.Cryptography.RSACryptoServiceProvider(1024);
    }
    // PKCS#1 RSAPrivateKey: version, modulus, exponent, d, p, q, dp, dq, inverseQ.
    var k = CryptoCaller.readDerIntegers(der);
    var p = k[4], q = k[5], dp = k[6], dq = k[7], inverseQ = k[8];
    var toBigInt = function (bytes) {
      return BigInt("0x" + Buffer.from(bytes).toString("hex"));
    };
    if (toBigInt(p) < toBigInt(q)) {
      // The library's CRT decryption needs p > q: swap the primes and recompute q^-1 mod p.
      [p, q, dp, dq] = [q, p, dq, dp];
      var hex = CryptoCaller.modInverse(toBigInt(q), toBigInt(p)).toString(16);
      inverseQ = Buffer.from(hex.length % 2 ? "0" + hex : hex, "hex");
    }
    var base64 = function (bytes) {
      return Buffer.from(bytes).toString("base64");
    };
    var provider = new security.Cryptography.RSACryptoServiceProvider();
    provider.FromXmlString(
      "<RSAKeyValue><Modulus>" + base64(k[1]) + "</Modulus><Exponent>" + base64(k[2]) +
        "</Exponent><P>" + base64(p) + "</P><Q>" + base64(q) + "</Q><DP>" + base64(dp) +
        "</DP><DQ>" + base64(dq) + "</DQ><InverseQ>" + base64(inverseQ) + "</InverseQ><D>" +
        base64(k[3]) + "</D></RSAKeyValue>"
    );
    return provider;
  }

  /**
   * Read the INTEGER values of a DER SEQUENCE, without their sign bytes.
   */
  static readDerIntegers(der) {
    var position = 0;
    var readLength = function () {
      var length = der[position++];
      if (length & 0x80) {
        var count = length & 0x7f;
        for (length = 0; count > 0; count--) {
          length = length * 256 + der[position++];
        }
      }
      return length;
    };
    if (der[position++] !== 0x30) {
      throw new Error("Unexpected RSA key encoding");
    }
    readLength();
    var values = [];
    while (position < der.length) {
      if (der[position++] !== 0x02) {
        throw new Error("Unexpected RSA key encoding");
      }
      var length = readLength();
      var value = der.subarray(position, position + length);
      position += length;
      while (value.length > 1 && value[0] === 0) {
        value = value.subarray(1);
      }
      values.push(value);
    }
    return values;
  }

  /**
   * The inverse of a modulo m (BigInt values), by the extended Euclidean algorithm.
   */
  static modInverse(a, m) {
    var r0 = m, r1 = a % m, t0 = BigInt(0), t1 = BigInt(1), quotient, next;
    while (r1 !== BigInt(0)) {
      quotient = r0 / r1;
      next = r0 - quotient * r1;
      r0 = r1;
      r1 = next;
      next = t0 - quotient * t1;
      t0 = t1;
      t1 = next;
    }
    return ((t0 % m) + m) % m;
  }

  /**
   * Execute a call to the TIB FINANCE API
   *
   * @param {*} url - The method name to call on TIB FINANCE (e.g., '/Data/ListCustomers')
   * @param {*} cryptedData - The encrypted data to send to TIB FINANCE
   * @returns
   */
  static performCall(url, data) {
    return new Promise(function (resolve, reject) {
      let encryptionKey;
      CryptoCaller.getCryptedCallKeyData()
        .then(function (callEncryptionKey) {
          encryptionKey = callEncryptionKey.key;
          return CryptoCaller.cryptData(data, callEncryptionKey);
        })
        .then(function (cryptedData) {
          return CryptoCaller.performTheCall(url, cryptedData);
        })
        .then(function (cryptedCallResult) {
          return CryptoCaller.decryptCallData(cryptedCallResult, encryptionKey);
        })
        .then(function (decryptedData) {
          resolve(decryptedData);
        })
        .catch(function (error) {
          reject(error);
        });
    });
  }

  /**
   * Encrypt the symmetric key and perform key exchange
   *
   * @returns
   */
  static getCryptedCallKeyData() {
    return new Promise(function (resolve, reject) {
      CryptoCaller.getPublicKey()
        .then((res) => CryptoCaller.cryptKeys(res.data)) //Crypt the symetric key and the local PublicKey(that the server will use the crypt the return) using the server provided public key.
        .then(function (data) {
          return CryptoCaller.performKeyExchange(data);
        })
        .then(resolve)
        .catch(reject);
    });
  }

  /**
   * Encrypt the data
   *
   * @param {*} data
   * @param {*} callEncryptionKey
   * @returns
   */
  static cryptData(data, callEncryptionKey) {
    var stringToCrypt, byteArrayToCrypt;

    stringToCrypt = JSON.stringify(data);
    byteArrayToCrypt = system.Text.Encoding.UTF8.GetBytes(stringToCrypt);

    return {
      callNode: callEncryptionKey.callNode,
      keyToken: callEncryptionKey.keyToken,
      ivBase64: system.Convert.ToBase64String(callEncryptionKey.iv),
      data: CryptoCaller.encryptRijdnael(
        callEncryptionKey.key,
        callEncryptionKey.iv,
        byteArrayToCrypt
      ),
    };
  }

  /**
   * Encryption method used to encrypt the data
   *
   * @param {*} key
   * @param {*} iv
   * @param {*} input
   * @returns
   */
  static encryptRijdnael(key, iv, input) {
    // Create an instance of the Rijndael class.
    var cipher = new system.Security.Cryptography.RijndaelManaged();
    // Get cryptor as system.Security.Cryptography.ICryptoTransform class.
    var cryptor = cipher.CreateEncryptor(key, iv);
    // Create new Input.
    return CryptoCaller.CipherStreamWriteToB64(cryptor, input);
  }

  static CipherStreamWriteToB64(cryptor, input) {
    var outputBuffer = CryptoCaller.CipherStreamWrite(cryptor, input);
    return system.Convert.ToBase64String(outputBuffer);
  }

  static CipherStreamWrite(cryptor, input) {
    var bufferLength = 0;

    if (input.length) {
      bufferLength = input.length;
    } else if (input.byteLength) {
      bufferLength = input.byteLength;
    }
    var inputBuffer = new system.Byte(bufferLength);
    // Copy data bytes to input buffer.
    system.Buffer.BlockCopy(input, 0, inputBuffer, 0, inputBuffer.length);
    // Create a MemoryStream to hold the output bytes.
    var stream = new system.IO.MemoryStream();
    // Create a CryptoStream through which we are going to be processing our data.
    var mode = system.Security.Cryptography.CryptoStreamMode.Write;
    var cryptoStream = new system.Security.Cryptography.CryptoStream(
      stream,
      cryptor,
      mode
    );
    // Start the crypting process.
    cryptoStream.Write(inputBuffer, 0, inputBuffer.length);
    // Finish crypting.
    cryptoStream.FlushFinalBlock();
    // Convert data from a memoryStream into a byte array.
    var outputBuffer = stream.ToArray();
    // Close both streams.
    stream.Close();
    cryptoStream.Close();
    return outputBuffer;
  }

  /**
   * Decrypt the data
   *
   * @param {*} cryptedCallResult
   * @param {*} encryptionKey
   * @returns
   */
  static decryptCallData(cryptedCallResult, encryptionKey) {
    var decryptedResponse;

    decryptedResponse = CryptoCaller.decryptRijdnael(
      encryptionKey,
      cryptedCallResult.iv,
      system.Convert.FromBase64String(cryptedCallResult.cryptedData)
    );

    return JSON.parse(decryptedResponse);
  }

  /**
   * Decryption method used to decrypt the data
   *
   * @param {*} key
   * @param {*} iv
   * @param {*} input
   * @returns
   */
  static decryptRijdnael(key, iv, input) {
    // Create an instance of the Rijndael class.
    var cipher = new system.Security.Cryptography.RijndaelManaged();
    // Get cryptor as system.Security.Cryptography.ICryptoTransform class.
    var cryptor = cipher.CreateDecryptor(key, iv);
    // Create new Input.
    return CryptoCaller.CipherStreamRead(cryptor, input);
  }

  static CipherStreamRead(cryptor, input) {
    var outputBuffer = CryptoCaller.CipherStreamReadBytes(cryptor, input);
    return system.Text.Encoding.UTF8.GetString(outputBuffer);
  }

  static CipherStreamReadBytes(cryptor, input) {
    var bufferLength = 0;

    if (input.length) {
      bufferLength = input.length;
    } else if (input.byteLength) {
      bufferLength = input.byteLength;
    }
    var inputBuffer = new system.Byte(bufferLength);
    // Copy data bytes to input buffer.
    system.Buffer.BlockCopy(input, 0, inputBuffer, 0, bufferLength);
    // Create a MemoryStream to hold the output bytes.
    var stream = new system.IO.MemoryStream();

    // Create a CryptoStream through which we are going to be processing our data.
    var mode = system.Security.Cryptography.CryptoStreamMode.Write;
    var cryptoStream = new system.Security.Cryptography.CryptoStream(
      stream,
      cryptor,
      mode
    );
    // Start the crypting process.
    cryptoStream.Write(inputBuffer, 0, bufferLength);
    // Finish crypting.
    cryptoStream.FlushFinalBlock();
    // Convert data from a memoryStream into a byte array.
    var outputBuffer = stream.ToArray();
    // Close both streams.
    stream.Close();
    cryptoStream.Close();

    return outputBuffer;
  }

  static callTibFinance(methodName, data) {
    return CryptoCaller.performCall(methodName, data);
  }
}

exports.CryptoCaller = CryptoCaller;
