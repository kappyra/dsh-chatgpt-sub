// dsh-chatgpt-sub — HTTP request body reader (shared by the host RPC routes and the local proxy)
//
// Why a separate copy: both sites used to have their own readBody, and on overflow they called
// req.destroy() in the same tick as the rejection. IncomingMessage.destroy() also destroys the underlying socket, so
// the 413 response the caller wanted to send could never be written - the client only saw a connection reset and
// had to guess it was a network failure. A 413 that cannot be sent makes the limit meaningless.
//
// Contract here:
//   - over the limit -> reject immediately with an error carrying status 413, without destroying the connection; later data is only drained,
//     not buffered (the data listener stays attached so the stream keeps flowing and is discarded as it is read).
//   - the caller can then write the real 413 response back, with connection: close,
//     and the server closes after delivery, leaving no half-open request body.
//   - under the limit -> resolve with the utf8 string on 'end'; a stream error rejects as-is.

export function readRequestBody(req, maxBytes) {
  return new Promise(function (resolve, reject) {
    let size = 0
    let settled = false
    const chunks = []
    req.on('data', function (chunk) {
      if (settled) return
      size += chunk.length
      if (size > maxBytes) {
        settled = true
        reject(Object.assign(new Error('payload too large'), { status: 413 }))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', function () {
      if (settled) return
      settled = true
      resolve(Buffer.concat(chunks).toString('utf8'))
    })
    req.on('error', function (err) {
      if (settled) return
      settled = true
      reject(err)
    })
  })
}
