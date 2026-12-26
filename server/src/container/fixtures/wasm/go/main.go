package main

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"strings"

	"go.bytecodealliance.org/cm"
	incominghandler "hobwork.dev/fixture/internal/wasi/http/incoming-handler"
	outgoinghandler "hobwork.dev/fixture/internal/wasi/http/outgoing-handler"
	"hobwork.dev/fixture/internal/wasi/http/types"
	"hobwork.dev/fixture/internal/wasi/io/streams"
)

type invocation struct {
	ID int64 `json:"id"`
}

type serializedRequest struct {
	Method  string     `json:"method"`
	URL     string     `json:"url"`
	Headers [][]string `json:"headers"`
	Body    string     `json:"body"`
}

type invokeMessage struct {
	Invocation invocation         `json:"invocation"`
	Handler    string             `json:"handler"`
	Request    *serializedRequest `json:"request"`
	Params     map[string]string  `json:"params"`
}

type config struct {
	Secrets map[string]string `json:"secrets"`
}

var counter int

func init() {
	incominghandler.Exports.Handle = handle
}

func fieldValue(value string) types.FieldValue {
	return types.FieldValue(cm.ToList([]byte(value)))
}

func readStream(stream streams.InputStream) []byte {
	var out []byte
	for {
		result := stream.BlockingRead(65536)
		if result.IsErr() {
			break
		}
		chunk := result.OK().Slice()
		if len(chunk) == 0 {
			break
		}
		out = append(out, chunk...)
	}
	return out
}

func urlParts(url string) (string, string, string) {
	scheme := "http"
	rest := url
	if before, after, ok := strings.Cut(url, "://"); ok {
		scheme = before
		rest = after
	}
	authority := rest
	path := "/"
	if index := strings.IndexByte(rest, '/'); index >= 0 {
		authority = rest[:index]
		path = rest[index:]
	}
	return scheme, authority, path
}

func sendHTTP(method, url string, headers map[string]string, body []byte) (int, []byte, error) {
	scheme, authority, path := urlParts(url)
	fields := types.NewFields()
	for name, value := range headers {
		if result := fields.Append(types.FieldName(name), fieldValue(value)); result.IsErr() {
			return 0, nil, fmt.Errorf("header %s failed", name)
		}
	}
	request := types.NewOutgoingRequest(fields)
	if method == "POST" {
		request.SetMethod(types.MethodPost())
	} else {
		request.SetMethod(types.MethodGet())
	}
	if scheme == "https" {
		request.SetScheme(cm.Some(types.SchemeHTTPS()))
	} else {
		request.SetScheme(cm.Some(types.SchemeHTTP()))
	}
	request.SetAuthority(cm.Some(authority))
	request.SetPathWithQuery(cm.Some(path))
	bodyResult := request.Body()
	outBody := bodyResult.OK()
	if body != nil {
		writeResult := outBody.Write()
		outStream := writeResult.OK()
		if result := outStream.BlockingWriteAndFlush(cm.ToList(body)); result.IsErr() {
			return 0, nil, fmt.Errorf("write request body failed")
		}
		outStream.ResourceDrop()
	}
	if result := types.OutgoingBodyFinish(*outBody, cm.None[types.Trailers]()); result.IsErr() {
		return 0, nil, fmt.Errorf("finish request body failed")
	}
	futureResult := outgoinghandler.Handle(request, cm.None[outgoinghandler.RequestOptions]())
	if futureResult.IsErr() {
		return 0, nil, fmt.Errorf("outgoing request failed")
	}
	future := futureResult.OK()
	pollable := future.Subscribe()
	pollable.Block()
	pollable.ResourceDrop()
	outerOption := future.Get()
	if outerOption.None() {
		return 0, nil, fmt.Errorf("no outgoing response yet")
	}
	outerResult := *outerOption.Some()
	if outerResult.IsErr() {
		return 0, nil, fmt.Errorf("outgoing response future failed")
	}
	innerResult := *outerResult.OK()
	if innerResult.IsErr() {
		return 0, nil, fmt.Errorf("outgoing response failed")
	}
	response := *innerResult.OK()
	status := uint16(response.Status())
	consumeResult := response.Consume()
	inBody := *consumeResult.OK()
	streamResult := inBody.Stream()
	inStream := *streamResult.OK()
	responseBody := readStream(inStream)
	inStream.ResourceDrop()
	inBody.ResourceDrop()
	response.ResourceDrop()
	future.ResourceDrop()
	return int(status), responseBody, nil
}

func headerEntries(request incominghandler.IncomingRequest) []cm.Tuple[types.FieldName, types.FieldValue] {
	return request.Headers().Entries().Slice()
}

func configFrom(entries []cm.Tuple[types.FieldName, types.FieldValue]) config {
	var raw string
	for _, entry := range entries {
		name := string(entry.F0)
		if strings.EqualFold(name, "x-hobwork-config") {
			value := cm.List[uint8](entry.F1).Slice()
			raw = string(value)
			break
		}
	}
	var cfg config
	if raw == "" {
		return cfg
	}
	decoded, err := base64.StdEncoding.DecodeString(raw)
	if err != nil {
		return cfg
	}
	if err := json.Unmarshal(decoded, &cfg); err != nil {
		return config{}
	}
	return cfg
}

func requestBodyText(message invokeMessage) string {
	if message.Request == nil || message.Request.Body == "" {
		return ""
	}
	decoded, err := base64.StdEncoding.DecodeString(message.Request.Body)
	if err != nil {
		return ""
	}
	return string(decoded)
}

func handleInvoke(message invokeMessage, cfg config) (map[string]any, error) {
	secret := cfg.Secrets["API_KEY"]
	params := message.Params
	switch params["kind"] {
	case "json":
		method := ""
		url := ""
		path := "/"
		if message.Request != nil {
			method = message.Request.Method
			url = message.Request.URL
			_, _, fullPath := urlParts(url)
			path = strings.SplitN(fullPath, "?", 2)[0]
		}
		return map[string]any{
			"language": "go",
			"handler":  message.Handler,
			"method":   method,
			"path":     path,
			"body":     requestBodyText(message),
			"params":   params,
			"secret":   secret,
			"real":     secret == "real-secret-value",
		}, nil
	case "log":
		line := map[string]any{
			"lines": []map[string]any{{
				"invocation": message.Invocation.ID,
				"level":      "info",
				"message":    fmt.Sprintf("go log %d", message.Invocation.ID),
			}},
		}
		data, err := json.Marshal(line)
		if err != nil {
			return nil, err
		}
		status, _, err := sendHTTP("POST", "http://hobwork.internal/v1/logs", map[string]string{"content-type": "application/json"}, data)
		if err != nil {
			return nil, err
		}
		return map[string]any{"logged": status == 204, "status": status}, nil
	case "fetch":
		headers := map[string]string{}
		if params["auth"] == "1" {
			headers["authorization"] = "Bearer " + secret
		}
		status, body, err := sendHTTP("GET", params["url"], headers, nil)
		if err != nil {
			return nil, err
		}
		return map[string]any{"language": "go", "status": status, "body": string(body)}, nil
	case "stdout":
		fmt.Println("go fixture stdout")
		return map[string]any{"printed": true}, nil
	case "count":
		counter++
		return map[string]any{"count": counter}, nil
	case "error":
		return nil, fmt.Errorf("go fixture exploded")
	default:
		return map[string]any{"kind": nil}, nil
	}
}

func respond(responseOut types.ResponseOutparam, status types.StatusCode, payload any) {
	data, _ := json.Marshal(payload)
	headers := types.NewFields()
	headers.Append(types.FieldName("content-type"), fieldValue("application/json"))
	response := types.NewOutgoingResponse(headers)
	response.SetStatusCode(status)
	bodyResult := response.Body()
	body := bodyResult.OK()
	streamResult := body.Write()
	outStream := streamResult.OK()
	var responseResult cm.Result[types.ErrorCodeShape, types.OutgoingResponse, types.ErrorCode]
	responseResult.SetOK(response)
	types.ResponseOutparamSet(responseOut, responseResult)
	outStream.BlockingWriteAndFlush(cm.ToList(data))
	outStream.ResourceDrop()
	types.OutgoingBodyFinish(*body, cm.None[types.Trailers]())
}

func handle(request incominghandler.IncomingRequest, responseOut incominghandler.ResponseOutparam) {
	path := request.PathWithQuery().Value()
	if path == "" {
		path = "/"
	}
	path = strings.SplitN(path, "?", 2)[0]
	entries := headerEntries(request)
	var body []byte
	consumeResult := request.Consume()
	if consumeResult.IsOK() {
		inBody := *consumeResult.OK()
		streamResult := inBody.Stream()
		if streamResult.IsOK() {
			inStream := *streamResult.OK()
			body = readStream(inStream)
			inStream.ResourceDrop()
		}
		inBody.ResourceDrop()
	}
	if path == "/ready" {
		respond(responseOut, 200, map[string]any{"ok": true, "protocolVersion": 1})
		return
	}
	if path != "/invoke" {
		respond(responseOut, 404, map[string]any{"error": "not found"})
		return
	}
	var message invokeMessage
	if err := json.Unmarshal(body, &message); err != nil {
		respond(responseOut, 200, map[string]any{
			"ok":    false,
			"error": map[string]any{"name": "Error", "message": "invalid invoke body: " + err.Error()},
		})
		return
	}
	cfg := configFrom(entries)
	payload, err := handleInvoke(message, cfg)
	if err != nil {
		respond(responseOut, 200, map[string]any{
			"ok":    false,
			"error": map[string]any{"name": "Error", "message": err.Error()},
		})
		return
	}
	payloadBytes, _ := json.Marshal(payload)
	encoded := base64.StdEncoding.EncodeToString(payloadBytes)
	respond(responseOut, 200, map[string]any{
		"ok": true,
		"response": map[string]any{
			"status":  200,
			"headers": [][]string{{"content-type", "application/json"}},
			"body":    encoded,
		},
	})
}

func main() {}
