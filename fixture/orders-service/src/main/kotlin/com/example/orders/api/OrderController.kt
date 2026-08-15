package com.example.orders.api

import io.swagger.v3.oas.annotations.Operation
import io.swagger.v3.oas.annotations.tags.Tag
import java.math.BigDecimal
import java.util.UUID
import org.springframework.http.HttpStatus
import org.springframework.http.ResponseEntity
import org.springframework.web.bind.annotation.DeleteMapping
import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.PathVariable
import org.springframework.web.bind.annotation.PostMapping
import org.springframework.web.bind.annotation.RequestBody
import org.springframework.web.bind.annotation.RequestHeader
import org.springframework.web.bind.annotation.RequestMapping
import org.springframework.web.bind.annotation.RequestParam
import org.springframework.web.bind.annotation.ResponseStatus
import org.springframework.web.bind.annotation.RestController

/**
 * What the service publishes. This is the inbound side — the operations a channel drives.
 */
@RestController
@RequestMapping("/api/orders")
@Tag(name = "orders")
class OrderController {

    @Operation(summary = "Place an order")
    @PostMapping
    @ResponseStatus(HttpStatus.ACCEPTED)
    fun place(
        @RequestBody request: PlaceOrderRequest,
        @RequestHeader("Idempotency-Key") idempotencyKey: String,
    ): OrderResponse = TODO()

    @Operation(summary = "Fetch one order")
    @GetMapping("/{orderId}")
    fun get(@PathVariable orderId: UUID): OrderResponse = TODO()

    @Operation(summary = "List orders for a customer")
    @GetMapping
    fun list(
        @RequestParam customerId: UUID,
        @RequestParam(required = false) status: OrderStatus?,
    ): List<OrderResponse> = TODO()

    @Operation(summary = "Cancel an order")
    @DeleteMapping("/{orderId}")
    fun cancel(@PathVariable orderId: UUID): ResponseEntity<Void> = TODO()
}

data class PlaceOrderRequest(
    val customerId: UUID,
    val sku: String,
    val quantity: Int,
    val amount: BigDecimal,
    val currency: String,
    val note: String?,
)

data class OrderResponse(
    val orderId: UUID,
    val customerId: UUID,
    val status: OrderStatus,
    val amount: BigDecimal,
    val currency: String,
    val placedAt: String,
)

enum class OrderStatus { PENDING, CONFIRMED, CANCELLED }
